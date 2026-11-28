'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { seedFotMobFixtureUniverse } = require('../../../src/infrastructure/fixture_universe/FixtureUniverse');
const { persistVerifiedAllocationAuthority } = require('../../../src/infrastructure/fixture_universe/AllocationAuthorityArtifact');
const { sha256Text } = require('../../../src/infrastructure/market_evidence/contracts');
const { openMarketEvidenceAuthoritySnapshot } = require('../../../src/infrastructure/market_evidence/authorityReader');
const { bootstrapMarketEvidenceTransactionStore } = require('../../../src/infrastructure/market_evidence/transactionStore');
const { createVerifiedTestReceipt } = require('../../helpers/market_evidence_authority');

const CLI = path.join(__dirname, '../../../scripts/ops/stage_d_capture_backfill.js');

function isolatedCapture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-d-capture-backfill-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const authority = path.join(root, 'transactions');
    const allocation = path.join(authority, 'allocation.authority.json');
    const evidence = path.join(root, 'capture');
    const fixture = path.join(root, 'fixtures.html');
    const captureId = 'captured-stage-d-1';
    const raw = fs.readFileSync(path.join(__dirname, '../../fixtures/market_evidence/the_odds_api_epl_h2h.minimal.json'), 'utf8');
    const [first] = JSON.parse(raw);
    const matches = Array.from({ length: 380 }, (_, index) => ({
        id: String(800000 + index),
        home: { name: index ? `Home ${index}` : first.home_team },
        away: { name: index ? `Away ${index}` : first.away_team },
        status: { utcTime: index ? '2026-10-01T15:00:00Z' : first.commence_time },
    }));
    const html = '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({
        query: { season: '2026/2027' }, props: { pageProps: { details: { id: 47 }, fixtures: { allMatches: matches } } },
    }) + '</script>';
    fs.writeFileSync(fixture, html, { mode: 0o444 });
    const universe = seedFotMobFixtureUniverse({ rawHtml: html, rawSha256: sha256Text(html), mode: 'INITIAL_SEED' });
    fs.mkdirSync(authority, { mode: 0o700 });
    persistVerifiedAllocationAuthority({ artifactPath: allocation, allocationAuthority: universe.allocationAuthority });
    bootstrapMarketEvidenceTransactionStore({ storeRoot: authority, allocationArtifactPath: allocation });
    const capture = createVerifiedTestReceipt({
        root: evidence, rawText: raw, overrides: {
            capture_id: captureId, acquisition_mode: 'LIVE_CAPTURE',
            provider_quota: { 'x-requests-last': '1', 'x-requests-remaining': '499', 'x-requests-used': '1' },
        },
    });
    const rawPath = path.join(evidence, capture.receipt.raw_evidence_reference);
    fs.mkdirSync(path.dirname(rawPath), { recursive: true });
    fs.writeFileSync(rawPath, raw, { mode: 0o444 });
    const args = ['--authority-root', authority, '--evidence-root', evidence,
        '--fixture-universe-raw', fixture, '--capture-id', captureId];
    return { root, authority, rawPath, args,
        reopen: () => openMarketEvidenceAuthoritySnapshot({ storeRoot: authority, allocationArtifactPath: allocation }) };
}

function run(mode, args) {
    const result = spawnSync(process.execPath, [CLI, mode, ...args], { encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
}

function ok(mode, args) {
    const result = run(mode, args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

function writeApproval(root, planSha, expiresAt) {
    const file = path.join(root, `approval-${fs.readdirSync(root).length}.json`);
    const bytes = JSON.stringify({
        schema_version: 'footballprediction-stage-d-capture-backfill-authorization/v1',
        approved_plan_sha256: planSha,
        expires_at: expiresAt,
    });
    fs.writeFileSync(file, bytes, { mode: 0o400 });
    return ['--authorization', file, '--expected-authorization-sha256', sha256Text(bytes)];
}

test('补录入口只发布获批的一批，并由新进程回读或重复执行', t => {
    const target = isolatedCapture(t);
    const ready = ok('plan', target.args);
    assert.equal(ready.status, 'READY');
    assert.equal(ready.plan.observation_count, 3);
    assert.equal(target.reopen().head_sequence, 0);
    assert.deepEqual(fs.readdirSync(path.join(target.authority, '.staging')), []);

    assert.equal(run('apply', target.args).status, 1);
    const expires = new Date(Date.now() + 60_000).toISOString();
    const authorization = writeApproval(target.root, ready.plan_sha256, expires);
    const badHash = [...authorization.slice(0, -1), '0'.repeat(64)];
    assert.equal(run('apply', [...target.args, ...badHash]).status, 1);
    const expired = writeApproval(target.root, ready.plan_sha256, '2000-01-01T00:00:00.000Z');
    assert.equal(run('apply', [...target.args, ...expired]).status, 1);
    const anotherTarget = isolatedCapture(t);
    assert.equal(run('apply', [...anotherTarget.args, ...authorization]).status, 1);
    assert.equal(anotherTarget.reopen().head_sequence, 0);
    const staging = path.join(target.authority, '.staging');
    const savedStaging = path.join(target.root, 'saved-staging');
    fs.renameSync(staging, savedStaging);
    fs.mkdirSync(staging, { mode: 0o700 });
    assert.equal(run('apply', [...target.args, ...authorization]).status, 1);
    fs.rmdirSync(staging);
    fs.renameSync(savedStaging, staging);
    assert.equal(target.reopen().head_sequence, 0);

    const unavailableAudit = process.getuid() === 0 ? 'PUBLICATION_AS_PRIVILEGED_IDENTITY'
        : spawnSync('getfacl', ['--version']).error ? 'PUBLICATION_ACL_EVIDENCE_MISSING' : null;
    if (unavailableAudit) {
        // 容器的身份或 ACL 证据不满足发布要求时，入口保留原状态。
        const denied = run('apply', [...target.args, ...authorization]);
        assert.equal(denied.status, 1);
        assert.equal(denied.stderr.trim(), `STAGE_D_BACKFILL_FAILED=${unavailableAudit}`);
        assert.equal(target.reopen().head_sequence, 0);
        return;
    }
    const applied = ok('apply', [...target.args, ...authorization]);
    assert.equal(applied.status, 'PUBLISHED');
    assert.equal(applied.new_observations, ready.plan.observation_count);
    const readback = ok('plan', target.args);
    const repeated = ok('apply', [...target.args, ...authorization]);
    assert.deepEqual(repeated, readback);
    assert.equal(repeated.plan_sha256, ready.plan_sha256);
    assert.equal(repeated.status, 'ALREADY_PUBLISHED');
    assert.equal(repeated.new_observations, 0);
    assert.equal(repeated.transaction_id, applied.transaction_id);
    assert.equal(repeated.available_at, applied.available_at);
    const snapshot = target.reopen();
    assert.equal(snapshot.head_sequence, 1);
    assert.equal(snapshot.observations.length, ready.plan.observation_count);
    assert.ok(snapshot.observations.every(row => row.projection_available_at === applied.available_at));
});

test('已保存原件变化或入口参数不合规时关闭计划与发布', t => {
    const target = isolatedCapture(t);
    const ready = ok('plan', target.args);
    const expires = new Date(Date.now() + 60_000).toISOString();
    const authorization = writeApproval(target.root, ready.plan_sha256, expires);
    assert.equal(run('plan', [...target.args, '--capture-id', 'duplicate-option']).status, 1);
    assert.equal(run('plan', [...target.args, '--api-key', 'unsupported']).status, 1);
    fs.chmodSync(target.rawPath, 0o600);
    fs.appendFileSync(target.rawPath, '\n');
    fs.chmodSync(target.rawPath, 0o444);
    assert.equal(run('plan', target.args).status, 1);
    assert.equal(run('apply', [...target.args, ...authorization]).status, 1);
    assert.equal(target.reopen().head_sequence, 0);
});
