#!/usr/bin/env node
'use strict';

// lifecycle: permanent
// 只从已留存的单次响应生成计划或发布赔率交易。
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { sha256Text, isUtcTimestamp } = require('../../src/infrastructure/market_evidence/contracts');
const { canonicalJson, hashCanonical } = require('../../src/infrastructure/market_evidence/transactionContract');
const { openMarketEvidenceAuthoritySnapshot, readPackage } = require('../../src/infrastructure/market_evidence/authorityReader');
const { loadVerifiedCaptureReceipt, readImmutableRaw } = require('../../src/infrastructure/market_evidence/evidenceStore');
const {
    classifyDuplicateCapture, createStageDProspectiveCandidateBuilder, createStageDTransactionPublisher,
} = require('../../src/infrastructure/market_evidence/stageDOperations');
const { verifyPublishedLogicalBatch } = require('../../src/infrastructure/market_evidence/offlinePipeline');
const { loadReplayUniverse, verifyPublicationIdentity } = require('./stage_d_controlled_initialization');

const INPUTS = ['authority-root', 'evidence-root', 'fixture-universe-raw', 'capture-id'];
const AUTHORIZATION = ['authorization', 'expected-authorization-sha256'];
const PLAN_SCHEMA = 'footballprediction-stage-d-capture-backfill-plan/v1';
const APPROVAL_SCHEMA = 'footballprediction-stage-d-capture-backfill-authorization/v1';
const MAX_APPROVAL_BYTES = 4096;

function parseCommand(argv) {
    const [mode, ...args] = argv;
    if (argv.length === 1 && mode === '--help') return { mode: 'help' };
    if (mode !== 'plan' && mode !== 'apply') throw new Error('expected plan or apply');
    const required = mode === 'apply' ? [...INPUTS, ...AUTHORIZATION] : INPUTS;
    const options = Object.fromEntries(required.map(name => [name, { type: 'string' }]));
    const { values, tokens } = parseArgs({ args, options, tokens: true, allowPositionals: false });
    if (tokens.length !== required.length || required.some(name => !values[name]?.trim())) {
        throw new Error('each required option must occur exactly once');
    }
    return { mode, values };
}

function canonicalPath(value) {
    if (!path.isAbsolute(value) || fs.realpathSync(value) !== value) {
        throw new Error('an exact absolute path without symlinks is required');
    }
    return value;
}

function readPrivateApproval(file) {
    const root = fs.statSync(path.dirname(file));
    const uid = process.getuid();
    if (root.uid !== uid || (root.mode & 0o777) !== 0o700) {
        throw new Error('the approval directory must be owner-only');
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o400 ||
            stat.size > MAX_APPROVAL_BYTES) {
            throw new Error('the approval must be a private immutable regular file');
        }
        const buffer = Buffer.alloc(MAX_APPROVAL_BYTES + 1);
        const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
        if (length !== stat.size) throw new Error('the approval changed while reading');
        return buffer.subarray(0, length);
    } finally {
        fs.closeSync(fd);
    }
}

function readApproval(values) {
    const bytes = readPrivateApproval(canonicalPath(values.authorization));
    if (sha256Text(bytes) !== values['expected-authorization-sha256']) {
        throw new Error('the approval hash does not match');
    }
    const approval = JSON.parse(bytes);
    if (!approval || canonicalJson(Object.keys(approval).sort()) !==
        canonicalJson(['approved_plan_sha256', 'expires_at', 'schema_version']) ||
        approval.schema_version !== APPROVAL_SCHEMA || !/^[a-f0-9]{64}$/.test(approval.approved_plan_sha256) ||
        !isUtcTimestamp(approval.expires_at) || Date.parse(approval.expires_at) <= Date.now()) {
        throw new Error('the approval contract is invalid or expired');
    }
    return approval;
}

function loadRetainedCapture(evidenceRoot, captureId) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(captureId)) throw new Error('capture id is invalid');
    const receiptPath = canonicalPath(path.join(evidenceRoot, 'receipts', `${captureId}.json`));
    const receiptEvidence = loadVerifiedCaptureReceipt({ receiptPath });
    const receipt = receiptEvidence.receipt;
    const options = receipt.sanitized_request_parameters;
    if (receipt.capture_id !== captureId || receipt.provider !== 'the-odds-api' ||
        receipt.acquisition_mode !== 'LIVE_CAPTURE' || receipt.http_status !== 200 ||
        receipt.provider_endpoint_identity !== 'api.the-odds-api.com/v4/sports/soccer_epl/odds' ||
        options.markets !== 'h2h' || options.regions !== 'uk' || options.oddsFormat !== 'decimal' ||
        receipt.provider_quota?.['x-requests-last'] !== '1' ||
        receipt.raw_evidence_reference !== `raw/${receipt.raw_sha256}.json`) {
        throw new Error('the receipt does not bind a retained Stage D single capture');
    }
    const rawPath = canonicalPath(path.join(evidenceRoot, receipt.raw_evidence_reference));
    const raw = readImmutableRaw({ rawPath, expectedSha256: receipt.raw_sha256 });
    if (Buffer.byteLength(raw) !== receipt.response_size_bytes) throw new Error('response size does not match');
    return { raw_text: raw, raw_sha256: receipt.raw_sha256, receipt_evidence: receiptEvidence };
}

function findPublishedManifest(storeRoot, snapshot, evidence) {
    const duplicate = classifyDuplicateCapture({ authoritySnapshot: snapshot, evidence });
    if (!duplicate.duplicate) return null;
    const { receipt, receipt_sha256: receiptHash } = evidence.receipt_evidence;
    if (duplicate.prior_capture_id !== receipt.capture_id) throw new Error('RAW belongs to another capture');
    const committed = path.join(storeRoot, 'committed');
    const matches = fs.readdirSync(committed).map(name => readPackage(committed, name).manifest)
        .filter(({ source }) => source.provider === receipt.provider && source.capture_id === receipt.capture_id &&
            source.receipt_sha256 === receiptHash && source.raw_sha256 === evidence.raw_sha256);
    if (matches.length !== 1) throw new Error('the existing capture did not resolve to one exact transaction');
    return matches[0];
}

function approvedPlan(binding, manifest) {
    return {
        schema_version: PLAN_SCHEMA,
        ...binding,
        source: manifest.source,
        parent_transaction_id: manifest.parent_transaction_id,
        parent_transaction_content_hash: manifest.parent_transaction_content_hash,
        parent_state_sha256: manifest.expected_parent_state_hash,
        transaction_sequence: manifest.sequence,
        logical_batch_key: manifest.logical_batch_key,
        logical_content_sha256: manifest.logical_content_hash,
        observation_count: manifest.observation_count,
        decision_count: manifest.decision_count,
        quarantine_count: manifest.quarantine_count,
        registry_delta_count: manifest.registry_delta_count,
    };
}

async function backfill(mode, values) {
    const approval = mode === 'apply' ? readApproval(values) : null;
    const storeRoot = canonicalPath(values['authority-root']);
    const evidenceRoot = canonicalPath(values['evidence-root']);
    const fixtureRawPath = canonicalPath(values['fixture-universe-raw']);
    const allocationArtifactPath = canonicalPath(path.join(storeRoot, 'allocation.authority.json'));
    const evidence = loadRetainedCapture(evidenceRoot, values['capture-id']);
    const { universe, raw_sha256: fixtureHash } = loadReplayUniverse({ fixtureRawPath, allocationArtifactPath });
    const publisher = createStageDTransactionPublisher({ storeRoot, allocationArtifactPath });
    const reopen = () => openMarketEvidenceAuthoritySnapshot({
        storeRoot, allocationArtifactPath, expectedRootIdentity: publisher.authority_root_identity,
        expectedCommittedIdentity: publisher.committed_identity,
    });
    const snapshot = reopen();
    const existing = findPublishedManifest(storeRoot, snapshot, evidence);
    const binding = {
        authority_root: storeRoot,
        authority_identity: publisher.authority_root_identity,
        committed_identity: publisher.committed_identity,
        staging_identity: publisher.staging_identity,
        allocation_sha256: snapshot.allocation.allocation_artifact_sha256,
        evidence_root: evidenceRoot,
        fixture_raw_path: fixtureRawPath,
        fixture_sha256: fixtureHash,
    };
    const builder = createStageDProspectiveCandidateBuilder({
        universe, supportedMarketKeys: ['h2h'], ignoreUnrequestedH2hLay: true,
    });
    const candidate = await builder.build({ authoritySnapshot: snapshot, evidence });
    const plan = approvedPlan(binding, existing || candidate.manifest);
    const planHash = hashCanonical(plan);
    if (approval && (approval.approved_plan_sha256 !== planHash || Date.parse(approval.expires_at) <= Date.now())) {
        throw new Error('the approved plan no longer matches the target or has expired');
    }
    if (existing) {
        const published = { transaction_id: existing.transaction_id };
        const availableAt = verifyPublishedLogicalBatch({
            storeRoot, candidate, published, freshAuthoritySnapshot: reopen(),
        });
        return { status: 'ALREADY_PUBLISHED', plan, plan_sha256: planHash, new_observations: 0,
            transaction_id: published.transaction_id, available_at: availableAt };
    }
    if (candidate.observation_count === 0) throw new Error('the retained capture produced no admissible odds');
    if (mode === 'plan') return { status: 'READY', plan, plan_sha256: planHash };

    const publicationIdentity = verifyPublicationIdentity({ '--authority-root': storeRoot });
    if (publicationIdentity.anchor_identity.dev !== publisher.authority_root_identity.dev ||
        publicationIdentity.anchor_identity.ino !== publisher.authority_root_identity.ino) {
        throw new Error('publication authority changed after planning');
    }
    if (Date.parse(approval.expires_at) <= Date.now()) throw new Error('the approval expired before publication');
    const published = publisher.publish(candidate);
    const availableAt = verifyPublishedLogicalBatch({
        storeRoot, candidate, published, freshAuthoritySnapshot: reopen(),
    });
    return { status: published.reused ? 'ALREADY_PUBLISHED' : 'PUBLISHED',
        plan, plan_sha256: planHash, new_observations: published.reused ? 0 : candidate.observation_count,
        transaction_id: published.transaction_id, available_at: availableAt };
}

async function main() {
    const { mode, values } = parseCommand(process.argv.slice(2));
    if (mode === 'help') {
        console.log('Stage D 已保存响应补录\n' +
            'stage_d_capture_backfill.js plan|apply --authority-root PATH --evidence-root PATH ' +
            '--fixture-universe-raw PATH --capture-id ID\n' +
            'apply 须另传 --authorization PATH --expected-authorization-sha256 SHA256');
        return;
    }
    console.log(JSON.stringify(await backfill(mode, values)));
}

if (require.main === module) {
    main().catch(error => {
        // 发布结果不明时保留现场，使用新的只读 plan 核对后再决定。
        process.stderr.write(`STAGE_D_BACKFILL_FAILED=${error.code || error.name}\n`);
        process.exitCode = 1;
    });
}
