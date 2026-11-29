#!/usr/bin/env node
'use strict';

// lifecycle: permanent
// 对照已保存的赔率和赛程，只输出核对结果。
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadReplayUniverse } = require('./stage_d_controlled_initialization');
const { loadVerifiedCaptureReceipt, readImmutableRaw } = require('../../src/infrastructure/market_evidence/evidenceStore');
const { reviewOddsFixtures } = require('../../src/infrastructure/fixture_universe/FixtureScheduleReconciliation');
const { team_mappings: teamMappings } = require('../../config/recon_config.json');

const FILE_FLAGS = ['fixture-universe-raw', 'allocation-authority', 'schedule', 'receipt', 'odds-raw'];
const INPUT_FLAGS = [...FILE_FLAGS, 'schedule-format', 'schedule-sha256', 'schedule-observed-at'];

function main(args = process.argv.slice(2)) {
    const { values, tokens } = parseArgs({
        args,
        options: {
            ...Object.fromEntries(INPUT_FLAGS.map(flag => [flag, { type: 'string' }])),
            help: { type: 'boolean' },
        },
        tokens: true,
    });
    const optionNames = tokens.map(token => token.name);
    if (new Set(optionNames).size !== optionNames.length) throw new Error('输入参数不能重复');
    if (values.help) {
        process.stdout.write('只读赛程和赔率核对\n' + INPUT_FLAGS.map(flag => '  --' + flag + ' <value>').join('\n') + '\n');
        return;
    }
    if (FILE_FLAGS.some(flag => !values[flag] || !path.isAbsolute(values[flag]))) {
        throw new Error('必须为五个输入文件指定绝对路径');
    }
    const { universe } = loadReplayUniverse({
        fixtureRawPath: values['fixture-universe-raw'],
        allocationArtifactPath: values['allocation-authority'],
    });
    const { receipt, receipt_sha256 } = loadVerifiedCaptureReceipt({ receiptPath: values.receipt });
    const params = receipt.sanitized_request_parameters;
    if (receipt.provider !== 'the-odds-api' || receipt.acquisition_mode !== 'LIVE_CAPTURE' ||
        receipt.http_status !== 200 || params.markets !== 'h2h' || params.oddsFormat !== 'decimal' || params.regions !== 'uk') {
        throw new Error('仅核对已保存的英超胜平负实采回执');
    }
    const oddsRawText = readImmutableRaw({ rawPath: values['odds-raw'], expectedSha256: receipt.raw_sha256 });
    if (Buffer.byteLength(oddsRawText) !== receipt.response_size_bytes) throw new Error('赔率原件字节数与回执不符');
    const text = readImmutableRaw({ rawPath: values.schedule, expectedSha256: values['schedule-sha256'] });
    const result = reviewOddsFixtures({
        universe, oddsRawText, oddsRawSha256: receipt.raw_sha256, receivedAt: receipt.response_received_at,
        schedule: { text, sha256: values['schedule-sha256'], observedAt: values['schedule-observed-at'], format: values['schedule-format'] },
        teamMappings, checkedAt: new Date().toISOString(),
    });
    process.stdout.write(JSON.stringify({ ...result, receipt_sha256 }, null, 2) + '\n');
}

if (require.main === module) {
    try {
        main();
    } catch {
        process.stderr.write('赛程核对失败，请检查输入文件权限、摘要、时间、赛事范围和回执。\n');
        process.exitCode = 1;
    }
}

module.exports = { main };
