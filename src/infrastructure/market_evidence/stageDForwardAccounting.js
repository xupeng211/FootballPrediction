'use strict';

// lifecycle: permanent
// 只读核验跨历史缺口后的记账起点与指定的一次请求。

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const stage = require('./stageDOperations');
const { openMarketEvidenceAuthoritySnapshot } = require('./authorityReader');
const { stableStringify } = require('./contracts');

const SCHEMA = 'footballprediction-stage-d-forward-opening/v1';
const DAY_MS = 86_400_000;
const DIGEST = /^[a-f0-9]{64}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function requireFact(holds, detail) {
    if (!holds) throw Object.assign(new Error(detail), { code: 'FORWARD_ACCOUNTING_BLOCKED' });
}

function exact(value, keys) {
    requireFact(value && Object.getPrototypeOf(value) === Object.prototype &&
        Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    '记账凭据字段无效');
}

function utc(value) {
    const ms = Date.parse(value);
    requireFact(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) &&
        Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/Z$/, value.length === 20 ? '.000Z' : 'Z'),
    '记账凭据时间无效');
    return ms;
}

function count(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function readBoundFile(filename, expected, limit = 1024 * 1024) {
    requireFact(typeof filename === 'string' && path.isAbsolute(filename) && DIGEST.test(expected || ''), '缺少独立固定的文件摘要或绝对路径');
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        requireFact(stat.isFile() && stat.size <= limit && !(stat.mode & 0o222), '凭据必须是大小受限的只读普通文件');
        // 读不超过既定上限。固定摘要绑定同一份已打开文件的原始字节。
        const bytes = Buffer.alloc(stat.size + 1);
        let n = 0;
        while (n < bytes.length) {
            const size = fs.readSync(fd, bytes, n, bytes.length - n, null);
            if (size === 0) break;
            n += size;
        }
        const content = bytes.subarray(0, n);
        requireFact(n === stat.size && createHash('sha256').update(content).digest('hex') === expected, '凭据文件摘要不符');
        return JSON.parse(content.toString('utf8'));
    } finally {
        fs.closeSync(fd);
    }
}

function sameLedger(ledger, binding) {
    exact(binding, ['epoch_id', 'genesis', 'entries', 'tail', 'consumed']);
    return ledger.epoch.epoch_id === binding.epoch_id &&
        ledger.epoch.genesis_entry_hash === binding.genesis &&
        ledger.entries.length === binding.entries &&
        ledger.last_entry_hash === binding.tail &&
        stage.ledgerUsageSummary(ledger).consumed_request_count === binding.consumed;
}

function verifyHistory(history, ledger, evidence, accountObservedAt) {
    exact(history, ['retained', 'reported_entries', 'reported_tail', 'reported_consumed', 'provider_effect', 'missing_entries']);
    const usage = stage.ledgerUsageSummary(ledger);
    requireFact(sameLedger(ledger, history.retained) &&
        usage.ambiguous_consumed_request_ids.length === 0 &&
        ledger.entries.every(entry => utc(entry.recorded_at) <= utc(accountObservedAt)) &&
        ledger.requests.every(row => row.terminal_state !== null),
    '旧账本与已核验前缀不符或仍有未终止请求');
    const prior = evidence.runtime_bindings;
    requireFact(evidence.candidate_status === 'PREPARED_NOT_AUTHORIZED' &&
        prior?.accounting_epoch_id === ledger.epoch.epoch_id &&
        prior?.ledger_entries === history.reported_entries &&
        prior?.ledger_last_entry_hash === history.reported_tail &&
        utc(evidence.prepared_at) < utc(accountObservedAt) &&
        prior?.consumed_requests === history.reported_consumed,
    '历史候选原件与已记载的尾部不符');
    requireFact(history.provider_effect === 'UNKNOWN' && history.missing_entries === true &&
        count(history.reported_entries) && history.reported_entries > ledger.entries.length &&
        count(history.reported_consumed) && history.reported_consumed >= usage.consumed_request_count &&
        DIGEST.test(history.reported_tail), '历史缺口或未知扣费标记缺失');
}

function verifyAccount(account, opening, config) {
    exact(account, ['provider', 'account_identity_sha256', 'period_id', 'period_start_at', 'period_end_at', 'observed_at', 'used', 'remaining']);
    requireFact(account.provider === stage.PROVIDER &&
        account.account_identity_sha256 === opening.account_identity_sha256 &&
        DIGEST.test(account.account_identity_sha256) &&
        account.period_id === config.billing_period_id &&
        utc(account.period_start_at) === utc(config.period_start_at) &&
        utc(account.period_end_at) === utc(config.period_end_at) &&
        count(account.used) && count(account.remaining) &&
        account.used + account.remaining === config.monthly_quota_limit,
    '账户身份、账期或额度原件无法绑定');
    requireFact(config.monthly_quota_limit === 500 && config.automated_spend_limit === 450 &&
        config.reserved_safety_buffer === 50 && config.expected_request_cost_credits === 1 &&
        config.max_provider_requests_per_cycle === 1, '请求预算超出试点范围');
}

function verifyOpening(opening, account, config, ledger, now) {
    exact(opening, [
        'schema_version', 'account_identity_sha256', 'account_sha256', 'history_sha256',
        'quota_config_sha256', 'history', 'segment', 'approved_at', 'expires_at',
        'run_id', 'request_id', 'account_exclusive', 'account_prior_usage_reconciled',
    ]);
    exact(opening.segment, ['epoch_id', 'genesis', 'head', 'state_hash']);
    requireFact(opening.schema_version === SCHEMA && opening.account_exclusive === true &&
        opening.account_prior_usage_reconciled === true, '缺少账户独占和已有消费归属记录');
    requireFact([opening.run_id, opening.request_id].every(value => typeof value === 'string' && TOKEN.test(value)),
        '缺少当次请求身份');
    verifyAccount(account, opening, config);
    const observed = utc(account.observed_at);
    const approved = utc(opening.approved_at);
    const started = utc(ledger.epoch.started_at);
    const expires = utc(opening.expires_at);
    requireFact(observed >= utc(config.period_start_at) && observed <= approved && approved <= started &&
        started <= utc(now) && started < expires && expires <= Math.min(observed + DAY_MS, utc(config.period_end_at)),
    '时点超出证据、账期或批准窗口');
    requireFact(ledger.epoch.epoch_id !== opening.history.retained.epoch_id &&
        ledger.epoch.epoch_id === opening.segment.epoch_id &&
        ledger.epoch.genesis_entry_hash === opening.segment.genesis &&
        ledger.epoch.start_authority_head === opening.segment.head &&
        ledger.epoch.start_authority_state_hash === opening.segment.state_hash, '后续账本不是已绑定的记账段');
}

function verifySingleRequest(ledger, opening, account, config, now) {
    if (ledger.entries.length === 0) return { state: 'PENDING', quota_receipt: null };
    requireFact(ledger.requests.length === 1 && ledger.requests[0].request_id === opening.request_id &&
        ledger.requests[0].run_id === opening.run_id &&
        ledger.entries.every(entry => utc(entry.recorded_at) >= utc(ledger.epoch.started_at) &&
            utc(entry.recorded_at) <= utc(now)), '后续账本包含超出试点的活动');
    const request = ledger.requests[0];
    if (request.terminal_state !== 'RESPONSE_RECEIVED' || request.transmitted_at === null ||
        request.provider_quota === null || request.receipt_evidence_reference === null) {
        return { state: 'STOPPED', quota_receipt: null };
    }
    const transmitted = utc(request.transmitted_at);
    requireFact(transmitted >= utc(ledger.epoch.started_at) && transmitted < utc(opening.expires_at),
        '传输超出绑定的记账窗口');
    verifyForwardResponseTime({
        transmittedAt: request.transmitted_at, requestStartedAt: request.transmitted_at,
        responseAt: request.response_received_at, checkedAt: now, config,
    });
    const reconciled = stage.reconcileProviderQuotaHeaders({
        headers: request.provider_quota.raw_headers,
        quotaConfig: config,
        expectedRequestCostCredits: 1,
        localConsumedAfterRequest: account.used + 1,
        previousProviderQuota: { reported_used: account.used, reported_remaining: account.remaining },
    });
    return { state: 'RECONCILED', quota_receipt: reconciled };
}

function verifyForwardResponseTime({ transmittedAt, requestStartedAt, responseAt, checkedAt, config, expiresAt = config.period_end_at }) {
    const transmitted = utc(transmittedAt);
    const started = utc(requestStartedAt);
    const response = utc(responseAt);
    requireFact(transmitted >= utc(config.period_start_at) && transmitted <= started &&
        started < utc(expiresAt) && started <= response && response < utc(config.period_end_at) &&
        response <= utc(checkedAt), '传输或回执超出绑定账期或核验时点');
}

function verifyIdleAndCurrent(input, opening, pending) {
    for (const root of [input.priorLedgerRoot, input.ledgerRoot]) {
        const lock = stage.inspectStageDRunLock({ operationRoot: root, runLockTrustRoot: input.runLockTrustRoot });
        requireFact(lock.state === 'ABSENT', `存在运行锁或待核对的运行状态 (${lock.error_code || lock.state})`);
    }
    if (!pending) return;
    const authority = openMarketEvidenceAuthoritySnapshot({
        storeRoot: input.authorityRoot,
        allocationArtifactPath: input.allocationAuthorityPath,
    });
    requireFact(authority.head_transaction_id === opening.segment.head &&
        authority.state_hash === opening.segment.state_hash, '交易状态已偏离记账起点');
}

function readForwardAccountingEvidence(input) {
    const opening = readBoundFile(input.openingPath, input.openingSha256);
    return {
        opening,
        account: readBoundFile(input.accountPath, opening.account_sha256),
        history: readBoundFile(input.historyPath, opening.history_sha256),
        checkpoint: readBoundFile(input.checkpointPath, input.checkpointSha256),
    };
}

function validateForwardAccountingEvidence({ evidence, prior, forward, config, openingSha256, quotaConfigSha256, now }) {
    const { opening, account, history, checkpoint } = evidence;
    requireFact(opening.quota_config_sha256 === quotaConfigSha256, '开账记录与当期配额配置摘要不符');
    verifyHistory(opening.history, prior, history, account.observed_at);
    verifyOpening(opening, account, config, forward, now);
    exact(checkpoint, ['opening_sha256', 'ledger']);
    requireFact(checkpoint.opening_sha256 === openingSha256 && sameLedger(forward, checkpoint.ledger), '后续账本与独立锚点不符');
    requireFact(account.used + 1 <= config.automated_spend_limit &&
        account.remaining - 1 >= config.reserved_safety_buffer, '预留一次请求会超过预算');
}

// 延续账使用首次开账原件来核对前缀，再使用单独观测的当期余额。
function validateSamePeriodContinuation({ evidence, prior, forward, config, authorization, observedAccount, receipt, now }) {
    const { forward_accounting: binding } = authorization;
    validateForwardAccountingEvidence({
        evidence, prior, forward, config, now, openingSha256: binding.opening_sha256,
        quotaConfigSha256: authorization.quota_config_sha256,
    });
    const { opening, account } = evidence;
    const first = verifySingleRequest(forward, opening, account, config, now);
    requireFact(first.state === 'RECONCILED', '续跑要求第一笔请求已完整对账');
    const [request] = forward.requests;
    requireFact(![...prior.requests, request].some(row => row.run_id === authorization.run_id ||
        row.request_id === authorization.request_id), '续跑不能重用旧运行或请求标识');
    const quota = first.quota_receipt;
    verifyCaptureReceipt(request, receipt, quota, config, now, opening.expires_at);
    verifyAccount(observedAccount, opening, config);
    const observedAt = utc(observedAccount.observed_at);
    requireFact(observedAt >= utc(request.response_received_at) && observedAt <= utc(authorization.issued_at) &&
        utc(authorization.expires_at) <= Math.min(observedAt + DAY_MS, utc(config.period_end_at)),
    '续跑的余额观测或授权超出当期证据窗口');
    requireFact(observedAccount.used === quota.reported_used && observedAccount.remaining === quota.reported_remaining,
        '当期账户余额偏离首笔已核实回执');
    requireFact(observedAccount.used + 1 <= config.automated_spend_limit &&
        observedAccount.remaining - 1 >= config.reserved_safety_buffer, '续跑预留超过当期预算');
    return { reported_used: observedAccount.used, reported_remaining: observedAccount.remaining };
}

function verifyCaptureReceipt(request, receipt, quota, config, now, expiresAt) {
    requireFact(receipt.provider === stage.PROVIDER && receipt.acquisition_mode === 'LIVE_CAPTURE' &&
        receipt.http_status >= 200 && receipt.http_status < 300 &&
        receipt.sanitized_request_parameters.markets === 'h2h' && receipt.sanitized_request_parameters.regions === 'uk' &&
        receipt.sanitized_request_parameters.oddsFormat === 'decimal' &&
        request.receipt_evidence_reference === `receipts/${receipt.capture_id}.json` &&
        utc(receipt.response_received_at) === utc(request.response_received_at) &&
        stableStringify(receipt.provider_quota) === stableStringify(quota.raw_headers),
    '正式采集回执与账本终态不符');
    verifyForwardResponseTime({
        transmittedAt: request.transmitted_at, requestStartedAt: receipt.request_started_at,
        responseAt: receipt.response_received_at, checkedAt: now, config, expiresAt,
    });
}

function utcMonth(period) {
    requireFact(/^\d{4}-(0[1-9]|1[0-2])$/.test(period), '账期不是有效 UTC 月');
    const start = `${period}-01T00:00:00Z`;
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    return { start: utc(start), end: Number(end) };
}

function validateNextPeriodAccount({ evidence, previousConfig, config, opening, authorization }) {
    exact(evidence, ['schema_version', 'reset_rule', 'previous_period_id', 'account']);
    const previous = utcMonth(previousConfig.billing_period_id);
    const current = utcMonth(config.billing_period_id);
    requireFact(evidence.schema_version === 'footballprediction-stage-d-next-period-account/v1' &&
        evidence.reset_rule === 'MONTHLY_FIRST_DAY_00_UTC' &&
        evidence.previous_period_id === previousConfig.billing_period_id &&
        previous.end === current.start && utc(previousConfig.period_start_at) >= previous.start &&
        utc(previousConfig.period_end_at) === previous.end &&
        utc(config.period_start_at) === current.start && utc(config.period_end_at) === current.end,
    '续跑只接受相邻且不重叠的已核实 UTC 账期');
    const { account } = evidence;
    verifyAccount(account, opening, config);
    const observedAt = utc(account.observed_at);
    requireFact(observedAt >= current.start && observedAt <= utc(authorization.issued_at) &&
        utc(authorization.expires_at) <= Math.min(observedAt + DAY_MS, current.end),
    '新账期账户观测或授权超出窗口');
    requireFact(account.used + 1 <= config.automated_spend_limit &&
        account.remaining - 1 >= config.reserved_safety_buffer, '新账期预留超过自动预算');
    return { reported_used: account.used, reported_remaining: account.remaining };
}

function validateClosedPeriod({ evidence, prior, forward, config, authorization, previous, firstReceipt, lastReceipt, now }) {
    const binding = authorization.forward_accounting;
    const old = previous.authorization;
    validateForwardAccountingEvidence({
        evidence, prior, forward, config, now, openingSha256: binding.opening_sha256,
        quotaConfigSha256: old.quota_config_sha256,
    });
    const entries = forward.entries;
    requireFact(entries.length === 6 && forward.requests.length === 2 &&
        entries.every((entry, index) => utc(entry.recorded_at) < utc(config.period_end_at) &&
            utc(entry.recorded_at) <= utc(now) && utc(entry.recorded_at) >= utc(entries[index - 1]?.recorded_at ?? forward.epoch.started_at)),
    '关闭账期必须保留两笔且仅两笔完整终态');
    const first = entries[2].request;
    const last = entries[5].request;
    requireFact(first.request_id === evidence.opening.request_id && last.request_id === old.request_id &&
        last.run_id === old.run_id && last.terminal_state === 'RESPONSE_RECEIVED' &&
        last.transmitted_at !== null && last.provider_quota !== null &&
        utc(entries[3].recorded_at) >= utc(first.response_received_at), '旧账期两笔终态与冻结授权不符');
    requireFact(![...prior.requests, ...forward.requests].some(row =>
        row.request_id === authorization.request_id || row.run_id === authorization.run_id), '新账期不能重用旧运行或请求标识');
    const baseline = validateSamePeriodContinuation({
        evidence: { ...evidence, checkpoint: previous.checkpoint }, prior,
        forward: { ...forward, requests: [first], entries: entries.slice(0, 3), last_entry_hash: entries[2].entry_hash },
        config, authorization: old, observedAccount: previous.account, receipt: firstReceipt, now,
    });
    const lastQuota = stage.reconcileProviderQuotaHeaders({
        headers: last.provider_quota.raw_headers, quotaConfig: config, expectedRequestCostCredits: 1,
        localConsumedAfterRequest: baseline.reported_used + 1, previousProviderQuota: baseline,
    });
    verifyCaptureReceipt(last, lastReceipt, lastQuota, config, now, old.expires_at);
    requireFact(utc(last.transmitted_at) >= utc(old.issued_at), '旧账期末笔早于获批传输窗口');
}

function inspectForwardAccounting(input) {
    for (const root of [input.priorLedgerRoot, input.ledgerRoot, input.authorityRoot, input.allocationAuthorityPath, input.runLockTrustRoot]) {
        requireFact(typeof root === 'string' && path.isAbsolute(root), '必须显式指定隔离目录的绝对路径');
    }
    const evidence = readForwardAccountingEvidence(input);
    const { opening, account } = evidence;
    const config = stage.validateQuotaConfiguration(readBoundFile(input.quotaConfigPath, opening.quota_config_sha256));
    const prior = stage.readRequestLedger({ ledgerRoot: input.priorLedgerRoot });
    const forward = stage.readRequestLedger({ ledgerRoot: input.ledgerRoot });
    validateForwardAccountingEvidence({
        evidence, prior, forward, config, openingSha256: input.openingSha256,
        quotaConfigSha256: opening.quota_config_sha256, now: input.now,
    });
    const reviewed = verifySingleRequest(forward, opening, account, config, input.now);
    const fresh = utc(input.now) < utc(opening.expires_at);
    const wouldReserve = reviewed.state === 'PENDING' && fresh;
    verifyIdleAndCurrent(input, opening, wouldReserve);
    return {
        mode: 'OFFLINE_FORWARD_ACCOUNTING',
        opening_sha256: input.openingSha256,
        state: reviewed.state,
        would_reserve_one: wouldReserve,
        forward_ledger_entries: forward.entries.length,
        forward_ledger_tail: forward.last_entry_hash,
        starting_used: account.used,
        starting_remaining: account.remaining,
        quota_receipt: reviewed.quota_receipt,
        provider_requests: 0,
        transmission_permitted: false,
    };
}

module.exports = {
    inspectForwardAccounting,
    readBoundFile,
    readForwardAccountingEvidence,
    validateForwardAccountingEvidence,
    validateSamePeriodContinuation,
    validateClosedPeriod,
    validateNextPeriodAccount,
    verifyForwardResponseTime,
};
