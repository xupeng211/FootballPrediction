'use strict';
/* eslint-disable max-lines -- the Stage D boundary keeps lock, ledger, adapter and failure ordering together for auditability. */

// Stage D operational controls deliberately live outside transaction-v1.  They
// govern whether an acquisition may happen; transaction-v1 remains the only
// canonical evidence publication authority.
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { isUtcTimestamp, sha256Text, stableStringify } = require('./contracts');
const { seedFotMobFixtureUniverse } = require('../fixture_universe/FixtureUniverse');
const { loadVerifiedAllocationAuthority } = require('../fixture_universe/AllocationAuthorityArtifact');
const { createCaptureReceipt, loadVerifiedCaptureReceipt } = require('./evidenceStore');
const { openMarketEvidenceAuthoritySnapshot, isVerifiedMarketEvidenceAuthoritySnapshot } = require('./authorityReader');
const { publishProspectiveMarketEvidenceTransaction } = require('./atomicPublisher');
const { isVerifiedProspectiveTransactionCandidate, buildProspectiveMarketEvidenceTransaction } = require('./prospectiveBatch');
const {
    STAGE_D_STABLE_PROXY_CONTRACT,
    resolveStageDStableProxyEndpoint,
    resolveStageDPreflightTarget,
    resolveStageDPreflightSecret,
    buildStageDProxyAgentUrl,
    createStageDHttpConnectProxyPreflight,
} = require('./stageDStableProxy');

const EPOCH_SCHEMA_VERSION = 'footballprediction-stage-d-request-accounting-epoch/v1';
const LEDGER_SCHEMA_VERSION = 'footballprediction-stage-d-request-ledger/v1';
const RUN_LOCK_SCHEMA_VERSION = 'footballprediction-stage-d-run-lock/v1';
const RUN_LOCK_GENERATION_SCHEMA_VERSION = 'footballprediction-stage-d-ledger-generation/v1';
const QUOTA_SCHEMA_VERSION = 'footballprediction-stage-d-quota-budget/v2';
const EPOCH_FILE = 'REQUEST_ACCOUNTING_EPOCH.json';
const ENTRY_DIRECTORY = 'entries';
const RUN_LOCK_FILE = 'stage-d-run.lock.json';
const RUN_LOCK_PARENT_FILE_PREFIX = '.stage-d-run-';
const RUN_LOCK_ANCESTOR_FILE_PREFIX = '.stage-d-run-ancestor-';
const RUN_LOCK_TRUST_FILE_PREFIX = '.stage-d-runtime-fence-';
const RUN_LOCK_GENERATION_FILE_PREFIX = '.stage-d-ledger-generation-';
const PROVIDER = 'the-odds-api';
const MARKET_SCOPE = 'EPL_1X2_H2H';
const TRUSTED_GIT_EXECUTABLE = '/usr/bin/git';
const TRUSTED_GIT_ENVIRONMENT = Object.freeze({
    PATH: '/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    LANG: 'C',
    LC_ALL: 'C',
});
const TRUSTED_GIT_CONFIG_OVERRIDES = Object.freeze([
    '-c', 'core.fsmonitor=false',
]);
const SUBSCRIPTION_TIER = 'starter_free';
const QUOTA_EVIDENCE_CLASS = 'OWNER_DECLARATION_PLUS_PUBLIC_PLAN_EVIDENCE';
const QUOTA_RESET_RULE = 'PROVIDER_RECONCILED__NO_UNVERIFIED_AUTOMATIC_RESET';
const LOCAL_LEDGER_AUTOMATIC_ZERO_ON_CALENDAR_CHANGE = false;
const CONFIGURED_MARKETS = Object.freeze(['h2h']);
const CONFIGURED_REGIONS = Object.freeze(['uk']);
const STAGE_D_MARKET_COUNT = CONFIGURED_MARKETS.length;
const STAGE_D_REGION_COUNT = CONFIGURED_REGIONS.length;
const EXPECTED_REQUEST_COST_CREDITS = STAGE_D_MARKET_COUNT * STAGE_D_REGION_COUNT;
const MAX_PROVIDER_REQUESTS_PER_CYCLE = 1;
const REQUIRED_QUOTA_HEADERS = Object.freeze(['x-requests-used', 'x-requests-remaining', 'x-requests-last']);
const PROVIDER_QUOTA_HEADER_PATTERN = /^(?:x-(?:requests|ratelimit|credits)-(?:remaining|used|last|limit|reset)|ratelimit-(?:remaining|used|limit|reset))$/i;
const HISTORICAL_PRE_EPOCH_REQUEST_TOTAL = 'AT_LEAST_2_CONFIRMED';
const HISTORICAL_PRE_EPOCH_EXACT_TOTAL = 'UNKNOWN';
const QUOTA_ADJUDICATION_SCHEMA_VERSION = 'footballprediction-stage-d-quota-adjudication/v1';
const QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION = 'footballprediction-stage-d-quota-adjudication/v2';
const QUOTA_ADJUDICATION_POLICY_VERSION = 'stage-d-conservative-quota-adjudication/v1';
const QUOTA_ADJUDICATION_REASON = 'HISTORICAL_QUOTA_HEADER_LOSS_AFTER_COMPLETED_2XX';
const QUOTA_ADJUDICATION_EFFECT_CLASSIFICATION = 'PROVIDER_EFFECT_UNKNOWN_BUT_BUDGETED_AS_CONSUMED';
const QUOTA_ADJUDICATION_USAGE_BASIS = 'POST_EPOCH_LOCAL_CONSUMED_UNITS__EACH_TRANSMISSION_MAY_HAVE_BEEN_CHARGED';
const QUOTA_ADJUDICATION_FILE_PATTERN = /^stage-d-quota-adjudication-[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.json$/;
const EVENT_TYPES = new Set([
    'REQUEST_INTENT',
    'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED',
    'RESPONSE_RECEIVED',
    'HTTP_FAILURE_AFTER_TRANSMISSION',
    'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION',
    'POST_RESPONSE_PROCESSING_FAILURE',
    'CANCELLED_BEFORE_TRANSMISSION',
]);
const TERMINAL_STATES = new Set([
    'RESPONSE_RECEIVED',
    'HTTP_FAILURE_AFTER_TRANSMISSION',
    'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION',
    'POST_RESPONSE_PROCESSING_FAILURE',
    'CANCELLED_BEFORE_TRANSMISSION',
]);
const activeLockTokens = new WeakSet();
const approvedTransports = new WeakSet();
const approvedPersistors = new WeakSet();
const approvedPublishers = new WeakSet();
const approvedCandidateBuilders = new WeakSet();
const approvedQuotaConfigs = new WeakSet();
// This capability is deliberately not exported.  A future owner-approved
// bootstrap must obtain/hold it in the same trusted process that supplies the
// verified quota configuration; a copied string must never arm live transport.
const STAGE_D_RUNTIME_AUTHORIZATION = Symbol('stage-d-runtime-authorization');
const STAGE_D_TEST_RUNTIME_AUTHORIZATION = Symbol('stage-d-test-runtime-authorization');
const STAGE_D_TRANSPORT_CALL_TOKEN = Object.freeze({ stage_d: 'transport-call' });
const CONTROLLED_AUTHORIZATION_WINDOW = Symbol('controlled-authorization-window');
const CONTROLLED_AUTHORIZATION_SCHEMA_VERSION = 'footballprediction-stage-d-controlled-initialization-authorization/v2';
const FORWARD_AUTHORIZATION_SCHEMA_VERSION = 'footballprediction-stage-d-controlled-initialization-authorization/v3';
const FORWARD_RUNTIME = Symbol('stage-d-forward-runtime');
const CONTROLLED_DEPLOYMENT = Symbol('stage-d-controlled-deployment');
const FORWARD_DEPLOYMENT_FENCE = '.stage-d-forward-active.json';
const CONTINUATION_AUTHORIZATION_SCHEMA_VERSION = 'footballprediction-stage-d-controlled-initialization-authorization/v4';
const FORWARD_ACTIVATION_SCHEMA_VERSION = 'footballprediction-stage-d-forward-activation/v1';
const CONTINUATION_FENCE = '.stage-d-forward-continuation-spent.json';
const NEXT_PERIOD_AUTHORIZATION_SCHEMA_VERSION = 'footballprediction-stage-d-controlled-initialization-authorization/v5';
const NEXT_PERIOD_FENCE = '.stage-d-forward-next-period-spent.json';
const CONTROLLED_DEPLOYMENT_LOCK = '.stage-d-controlled-deployment.lock.json';
const CONTROLLED_AUTHORIZATION_STATUS = 'OWNER_AND_CHIEF_ENGINEER_AUTHORIZED';
const CONTROLLED_AUTHORIZATION_MISSION = 'CONTROLLED_STAGE_D_SINGLE_CYCLE';
const CONTROLLED_AUTHORIZATION_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const CONTROLLED_AUTHORIZATION_CONSUMPTION_FILE_PREFIX = '.stage-d-authorization-consumed-';
const DIRECTORY_FD_ROOT = '/proc/self/fd';

function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    throw error;
}

function createStageDTestRuntimeAuthorization() {
    if (process.env.NODE_ENV !== 'test') fail('STAGE_D_NOT_AUTHORIZED', 'test runtime authorization is unavailable outside NODE_ENV=test');
    return STAGE_D_TEST_RUNTIME_AUTHORIZATION;
}

function createStageDProductionQuotaConfiguration(value, { now } = {}) {
    const normalized = validateQuotaConfiguration(value, { now });
    approvedQuotaConfigs.add(normalized);
    return normalized;
}

// Data-only metadata for offline Gate 3 candidate preparation. This does not
// expose a runtime capability, authorization, transport, consumption path or secret.
function getStageDControlledAuthorizationContract() {
    return Object.freeze({
        schema_version: CONTROLLED_AUTHORIZATION_SCHEMA_VERSION,
        authorization_status: CONTROLLED_AUTHORIZATION_STATUS,
        mission: CONTROLLED_AUTHORIZATION_MISSION,
        max_lifetime_ms: CONTROLLED_AUTHORIZATION_MAX_LIFETIME_MS,
        provider: PROVIDER,
        configured_markets: Object.freeze([...CONFIGURED_MARKETS]),
        configured_regions: Object.freeze([...CONFIGURED_REGIONS]),
        max_provider_requests: MAX_PROVIDER_REQUESTS_PER_CYCLE,
        expected_request_cost_credits: EXPECTED_REQUEST_COST_CREDITS,
    });
}

function assertPlainObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
        fail('INVALID_CONTRACT', `${label} must be a plain object`);
    }
}

function clonePlainData(value, label, seen = new Set()) {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object') fail('INVALID_CONTRACT', `${label} contains executable or unsupported data`);
    if (seen.has(value)) fail('INVALID_CONTRACT', `${label} contains a cycle`);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null && !Array.isArray(value)) fail('INVALID_CONTRACT', `${label} must contain plain data`);
    const nextSeen = new Set(seen);
    nextSeen.add(value);
    const output = Array.isArray(value) ? [] : {};
    for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) fail('INVALID_CONTRACT', `${label}.${key} must be a data property`);
        output[key] = clonePlainData(descriptor.value, `${label}.${key}`, nextSeen);
    }
    return output;
}

function assertExactKeys(value, keys, label) {
    assertPlainObject(value, label);
    const actual = Object.keys(value).sort();
    const expected = [...keys].sort();
    if (stableStringify(actual) !== stableStringify(expected)) fail('INVALID_CONTRACT', `${label} fields are invalid`);
}

function assertToken(value, label) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
        fail('INVALID_CONTRACT', `${label} is invalid`);
    }
    return value;
}

function assertUtc(value, label, nullable = false) {
    if (value === null && nullable) return null;
    if (!isUtcTimestamp(value)) fail('INVALID_CONTRACT', `${label} must be UTC ISO-8601`);
    return value;
}

function assertNonNegativeInteger(value, label) {
    if (!Number.isInteger(value) || value < 0) fail('INVALID_CONTRACT', `${label} must be a non-negative integer`);
    return value;
}

function canonicalBytes(value) {
    return `${stableStringify(value)}\n`;
}

function assertDirectoryIdentityRecord(value, label) {
    const fields = ['dev', 'ino', 'mode', 'uid', 'gid'];
    assertExactKeys(value, fields, label);
    for (const field of fields) assertNonNegativeInteger(value[field], `${label}.${field}`);
}

function directoryIdentity(directory, label) {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_PATH', `${label} must be a non-symlink directory`);
    return directoryIdentityFromStat(stat);
}

function sameDirectoryIdentity(left, right) {
    return Boolean(left && right
        && left.dev === right.dev
        && left.ino === right.ino
        && left.mode === right.mode
        && left.uid === right.uid
        && left.gid === right.gid);
}

function directoryIdentityFromStat(stat) {
    return Object.freeze({ dev: stat.dev, ino: stat.ino, mode: stat.mode, uid: stat.uid, gid: stat.gid });
}

function trustedDirectoryIdentity(directory, label) {
    const descriptor = openTrustedDirectoryDescriptor(directory, label);
    try {
        return descriptor.identity;
    } finally {
        closeDirectoryDescriptor(descriptor);
    }
}

function assertDirectoryIdentity(directory, expected, label) {
    const observed = trustedDirectoryIdentity(directory, label);
    if (!sameDirectoryIdentity(observed, expected)) fail('DIRECTORY_IDENTITY_CHANGED', `${label} identity changed during the cycle`);
    return observed;
}

function openDirectoryDescriptor(directory, label, expected = null) {
    const resolved = path.resolve(directory);
    const observed = fs.lstatSync(resolved);
    if (observed.isSymbolicLink() || !observed.isDirectory()) fail('UNSAFE_PATH', `${label} must be a non-symlink directory`);
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0));
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isDirectory()) fail('UNSAFE_PATH', `${label} descriptor is not a directory`);
        if (!sameDirectoryIdentity(stat, observed)) fail('DIRECTORY_IDENTITY_CHANGED', `${label} changed during open`);
        if (expected && !sameDirectoryIdentity(stat, expected)) fail('DIRECTORY_IDENTITY_CHANGED', `${label} changed during open`);
        return Object.freeze({ fd, path: resolved, identity: directoryIdentityFromStat(stat) });
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function openChildDirectoryDescriptor(parentFd, name, label, expected = null) {
    const childPath = scopedPath(parentFd, name);
    const observed = fs.lstatSync(childPath);
    if (observed.isSymbolicLink() || !observed.isDirectory()) fail('UNSAFE_PATH', `${label} must be a non-symlink directory`);
    const fd = fs.openSync(childPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0));
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isDirectory()) fail('UNSAFE_PATH', `${label} descriptor is not a directory`);
        if (!sameDirectoryIdentity(stat, observed)) fail('DIRECTORY_IDENTITY_CHANGED', `${label} changed during open`);
        if (expected && !sameDirectoryIdentity(stat, expected)) fail('DIRECTORY_IDENTITY_CHANGED', `${label} changed during open`);
        return Object.freeze({ fd, path: childPath, identity: directoryIdentityFromStat(stat) });
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

// Open a sensitive root through a descriptor for its parent, then compare the
// child identity before and after the child open.  This closes the common
// lstat(root) -> open(root) window in which a same-type directory could be
// swapped underneath the caller.  The returned descriptor is the authority;
// subsequent mutations resolve children through its fd.
function openTrustedDirectoryDescriptor(directory, label, expected = null) {
    const resolved = path.resolve(directory);
    const parentPath = path.dirname(resolved);
    const name = path.basename(resolved);
    if (!name || name === '.' || name === '..') fail('UNSAFE_PATH', `${label} path is invalid`);
    const parentDescriptor = openDirectoryDescriptor(parentPath, `${label} parent`);
    try {
        const observed = directoryIdentity(scopedPath(parentDescriptor.fd, name), label);
        const identity = expected || observed;
        if (expected && !sameDirectoryIdentity(observed, expected)) {
            fail('DIRECTORY_IDENTITY_CHANGED', `${label} changed before open`);
        }
        const child = openChildDirectoryDescriptor(parentDescriptor.fd, name, label, identity);
        return Object.freeze({ ...child, path: resolved });
    } finally {
        closeDirectoryDescriptor(parentDescriptor);
    }
}

function closeDirectoryDescriptor(descriptor) {
    if (descriptor && Number.isInteger(descriptor.fd)) fs.closeSync(descriptor.fd);
}

function runLockParentFile(operationRoot) {
    const resolved = path.resolve(operationRoot);
    return `${RUN_LOCK_PARENT_FILE_PREFIX}${sha256Text(resolved)}.parent.lock.json`;
}

function runLockAncestorFile(operationRoot) {
    const resolved = path.resolve(operationRoot);
    return `${RUN_LOCK_ANCESTOR_FILE_PREFIX}${sha256Text(resolved)}.parent.lock.json`;
}

function runLockTrustFile(operationRoot) {
    const resolved = path.resolve(operationRoot);
    return `${RUN_LOCK_TRUST_FILE_PREFIX}${sha256Text(resolved)}.lock.json`;
}

function runLockGenerationFile(operationRoot, entryCount) {
    assertNonNegativeInteger(entryCount, 'ledger generation entry_count');
    const resolved = path.resolve(operationRoot);
    return `${RUN_LOCK_GENERATION_FILE_PREFIX}${sha256Text(resolved)}-${String(entryCount).padStart(12, '0')}.json`;
}

function defaultRunLockTrustRoot(operationRoot) {
    const resolved = path.resolve(operationRoot);
    // The test-only fallback is deterministic per operation root and lives
    // outside the operation-root parent.  Production callers must supply an
    // owner-controlled path explicitly (see resolveRunLockTrustRoot).
    return path.join(
        path.dirname(path.dirname(resolved)),
        '.stage-d-runtime-trust',
        sha256Text(resolved),
    );
}

function resolveRunLockTrustRoot(operationRoot, supplied) {
    if (supplied !== undefined && (typeof supplied !== 'string' || !supplied.trim())) {
        fail('UNSAFE_TRUST_ROOT', 'runLockTrustRoot must be an explicit non-empty path');
    }
    const resolvedOperationRoot = path.resolve(operationRoot);
    const resolvedTrustRoot = typeof supplied === 'string' && supplied.trim()
        ? path.resolve(supplied)
        : defaultRunLockTrustRoot(resolvedOperationRoot);
    const trustContainsOperation = path.relative(resolvedTrustRoot, resolvedOperationRoot);
    const operationContainsTrust = path.relative(resolvedOperationRoot, resolvedTrustRoot);
    const isNested = relative => relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    if (isNested(trustContainsOperation) || isNested(operationContainsTrust)) {
        fail('UNSAFE_TRUST_ROOT', 'runtime trust root must be a separate path domain from the Stage D operation root');
    }
    if (typeof supplied === 'string' && supplied.trim()) return resolvedTrustRoot;
    if (process.env.NODE_ENV !== 'test') fail('RUN_LOCK_TRUST_ROOT_REQUIRED', 'production Stage D runs require an explicit external runtime trust root');
    return resolvedTrustRoot;
}

function assertControlledTrustParentChain(directory) {
    let current = path.dirname(path.resolve(directory));
    let atFilesystemRoot = false;
    while (!atFilesystemRoot) {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_TRUST_ROOT', 'runtime trust-root parent chain must contain real directories');
        const owner = typeof process.getuid === 'function' ? process.getuid() : stat.uid;
        if ((stat.uid !== owner && stat.uid !== 0) || (stat.mode & 0o022) !== 0) fail('UNSAFE_TRUST_ROOT', 'runtime trust-root parent chain must be runtime- or root-owned and not group/world writable');
        atFilesystemRoot = current === path.dirname(current);
        current = path.dirname(current);
    }
}

function openTrustedRuntimeRoot(operationRoot, trustRoot, expected = null) {
    const resolvedTrustRoot = resolveRunLockTrustRoot(operationRoot, trustRoot);
    if (!fs.existsSync(resolvedTrustRoot) && process.env.NODE_ENV === 'test') {
        fs.mkdirSync(resolvedTrustRoot, { recursive: true, mode: 0o700 });
    }
    const descriptor = openTrustedDirectoryDescriptor(resolvedTrustRoot, 'Stage D runtime trust root', expected);
    const stat = fs.fstatSync(descriptor.fd);
    const owner = typeof process.getuid === 'function' ? process.getuid() : stat.uid;
    if (stat.uid !== owner || (stat.mode & 0o022) !== 0) {
        closeDirectoryDescriptor(descriptor);
        fail('UNSAFE_TRUST_ROOT', 'Stage D runtime trust root must be owned by the runtime user and not group/world writable');
    }
    if (process.env.NODE_ENV !== 'test') {
        try {
            assertControlledTrustParentChain(resolvedTrustRoot);
        } catch (error) {
            closeDirectoryDescriptor(descriptor);
            throw error;
        }
    }
    return Object.freeze({ ...descriptor, path: resolvedTrustRoot });
}

// Keep the parent descriptor open for the complete lock lifetime.  The parent
// sentinel is deliberately outside the operation root: replacing the root
// directory therefore cannot make an active run invisible to the next run.
function openTrustedRootWithParent(directory, label, expected = null) {
    const resolved = path.resolve(directory);
    const parentPath = path.dirname(resolved);
    const name = path.basename(resolved);
    if (!name || name === '.' || name === '..') fail('UNSAFE_PATH', `${label} path is invalid`);
    const ancestorPath = path.dirname(parentPath);
    const ancestorName = path.basename(parentPath);
    const ancestorDescriptor = ancestorName && ancestorName !== '.' && ancestorName !== '..'
        ? openDirectoryDescriptor(ancestorPath, `${label} ancestor`)
        : null;
    let parentDescriptor;
    try {
        parentDescriptor = ancestorDescriptor
            ? openChildDirectoryDescriptor(ancestorDescriptor.fd, ancestorName, `${label} parent`)
            : openDirectoryDescriptor(parentPath, `${label} parent`);
        const observed = directoryIdentity(scopedPath(parentDescriptor.fd, name), label);
        if (expected && !sameDirectoryIdentity(observed, expected)) {
            fail('DIRECTORY_IDENTITY_CHANGED', `${label} changed before open`);
        }
        const rootDescriptor = openChildDirectoryDescriptor(parentDescriptor.fd, name, label, expected || observed);
        return Object.freeze({ ancestorDescriptor, parentDescriptor, rootDescriptor: Object.freeze({ ...rootDescriptor, path: resolved }) });
    } catch (error) {
        closeDirectoryDescriptor(parentDescriptor);
        closeDirectoryDescriptor(ancestorDescriptor);
        throw error;
    }
}

function scopedPath(directoryFd, name) {
    if (!Number.isInteger(directoryFd) || directoryFd < 0 || typeof name !== 'string' || name.includes('/') || name === '' || name === '.' || name === '..') {
        fail('UNSAFE_PATH', 'directory-scoped path is invalid');
    }
    if (process.platform !== 'linux') fail('UNSUPPORTED_PLATFORM', 'directory-scoped Stage D mutation requires Linux /proc/self/fd');
    return path.join(DIRECTORY_FD_ROOT, String(directoryFd), name);
}

function directoryFdPath(directoryFd) {
    if (!Number.isInteger(directoryFd) || directoryFd < 0) fail('UNSAFE_PATH', 'directory descriptor is invalid');
    if (process.platform !== 'linux') fail('UNSUPPORTED_PLATFORM', 'descriptor-bound Stage D publication requires Linux /proc/self/fd');
    return path.join(DIRECTORY_FD_ROOT, String(directoryFd));
}

function fsyncDirectoryFd(directoryFd) {
    const fd = fs.openSync(path.join(DIRECTORY_FD_ROOT, String(directoryFd)), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function ensureChildDirectoryDescriptor(parentDescriptor, name, label) {
    try {
        return openChildDirectoryDescriptor(parentDescriptor.fd, name, label);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        fs.mkdirSync(scopedPath(parentDescriptor.fd, name), { mode: 0o700 });
        fsyncDirectoryFd(parentDescriptor.fd);
        return openChildDirectoryDescriptor(parentDescriptor.fd, name, label);
    }
}

// eslint-disable-next-line complexity -- descriptor/inode/permission checks are deliberately explicit for governed evidence.
function readRegularFileBytes(filePath, label, { immutable = true, encoding = 'utf8' } = {}) {
    const before = fs.lstatSync(filePath);
    if (before.isSymbolicLink() || !before.isFile()) fail('UNSAFE_PATH', `${label} must be a regular file`);
    if (immutable && (before.mode & 0o222) !== 0) fail('MUTABLE_EVIDENCE', `${label} must be read-only`);
    let fd;
    try {
        fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) fail('UNSAFE_PATH', `${label} changed during open`);
        if (immutable && (opened.mode & 0o222) !== 0) fail('MUTABLE_EVIDENCE', `${label} became writable during open`);
        const bytes = fs.readFileSync(fd, encoding);
        const after = fs.fstatSync(fd);
        if (after.dev !== opened.dev || after.ino !== opened.ino) fail('UNSAFE_PATH', `${label} changed during read`);
        if (immutable && (after.mode & 0o222) !== 0) fail('MUTABLE_EVIDENCE', `${label} became writable during read`);
        return Object.freeze({ bytes, stat: opened });
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function parseJsonInputBytes(bytes, label) {
    try {
        return JSON.parse(bytes);
    } catch (error) {
        fail('INVALID_JSON', `${label} is invalid JSON: ${error.message}`);
    }
}

function readBoundQuotaConfiguration({ quotaConfigPath, expectedSha256, immutable = false } = {}) {
    const observed = readRegularFileBytes(quotaConfigPath, 'Stage D quota configuration', { immutable });
    const observedSha256 = sha256Text(observed.bytes);
    if (observedSha256 !== expectedSha256) fail('AUTHORIZATION_QUOTA_MISMATCH', 'authorization quota configuration hash does not match the bytes read from the governed configuration');
    return Object.freeze({
        value: Object.freeze(parseJsonInputBytes(observed.bytes, 'Stage D quota configuration')),
        sha256: observedSha256,
    });
}

function readBoundFixtureUniverse({ fixtureUniverseRawPath, allocationArtifactPath, expectedSha256, testUniverse = null } = {}) {
    const observed = readRegularFileBytes(fixtureUniverseRawPath, 'Stage D fixture-universe RAW', { immutable: false });
    const observedSha256 = sha256Text(observed.bytes);
    if (observedSha256 !== expectedSha256) fail('AUTHORIZATION_FIXTURE_UNIVERSE_MISMATCH', 'authorization fixture-universe RAW hash does not match the bytes read from the replay input');
    if (testUniverse !== null) {
        if (process.env.NODE_ENV !== 'test' || !testUniverse || typeof testUniverse !== 'object') fail('STAGE_D_INPUT_BINDING_FORBIDDEN', 'fixture universe injection is test-only');
        return Object.freeze({ universe: testUniverse, raw_sha256: observedSha256 });
    }
    const allocation = loadVerifiedAllocationAuthority({ artifactPath: allocationArtifactPath });
    const universe = seedFotMobFixtureUniverse({
        rawHtml: observed.bytes,
        rawSha256: observedSha256,
        allocation: allocation.allocationSnapshot,
        allocationAuthority: allocation.allocationAuthority,
        manifest: { raw_file_relative_path: path.basename(fixtureUniverseRawPath) },
        mode: 'REPLAY',
    });
    return Object.freeze({ universe, raw_sha256: observedSha256 });
}

function readCanonicalJson(filePath, label, options = {}) {
    const { bytes } = readRegularFileBytes(filePath, label, options);
    return parseCanonicalJsonBytes(bytes, label);
}

function parseCanonicalJsonBytes(bytes, label) {
    let parsed;
    try {
        parsed = JSON.parse(bytes);
    } catch (error) {
        fail('INVALID_JSON', `${label} is invalid JSON: ${error.message}`);
    }
    if (bytes !== canonicalBytes(parsed)) fail('NON_CANONICAL_EVIDENCE', `${label} must use canonical serialization`);
    return parsed;
}

function assertSha256(value, label) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('INVALID_AUTHORIZATION', `${label} must be a lowercase SHA-256`);
    return value;
}

function assertGitObjectSha(value, label) {
    if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) fail('INVALID_AUTHORIZATION', `${label} must be a lowercase Git object SHA`);
    return value;
}

// eslint-disable-next-line complexity -- trusted source verification intentionally enumerates each fail-closed provenance check.
function resolveStageDGitSourceBinding({
    repoRoot = path.resolve(__dirname, '../../..'),
    testRuntimeAuthorization = null,
} = {}) {
    const testOnlySourceBinding = testRuntimeAuthorization === STAGE_D_TEST_RUNTIME_AUTHORIZATION;
    if (testOnlySourceBinding && process.env.NODE_ENV !== 'test') {
        fail('STAGE_D_NOT_AUTHORIZED', 'test runtime source binding is unavailable outside NODE_ENV=test');
    }
    const resolvedRepoRoot = path.resolve(repoRoot);
    let trustedGitRoot;
    let trustedGitStat;
    try {
        trustedGitRoot = fs.realpathSync.native(resolvedRepoRoot);
        trustedGitStat = fs.lstatSync(TRUSTED_GIT_EXECUTABLE);
    } catch {
        fail('QUOTA_ADJUDICATION_SOURCE_UNAVAILABLE', 'trusted Git executable is unavailable');
    }
    if (!trustedGitStat.isFile() || trustedGitStat.uid !== 0 || (trustedGitStat.mode & 0o022) !== 0 || (trustedGitStat.mode & 0o111) === 0) {
        fail('QUOTA_ADJUDICATION_SOURCE_UNAVAILABLE', 'trusted Git executable is not a root-owned, non-writable executable');
    }
    const runGit = (args, label) => {
        try {
            return execFileSync(TRUSTED_GIT_EXECUTABLE, [
                ...TRUSTED_GIT_CONFIG_OVERRIDES,
                '-c', `safe.directory=${trustedGitRoot}`,
                '-C', resolvedRepoRoot,
                ...args,
            ], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                // Node's coverage runner adds NODE_V8_COVERAGE to a child
                // environment.  Keep the policy immutable while handing the
                // child-process API a mutable copy for that runtime addition.
                env: { ...TRUSTED_GIT_ENVIRONMENT },
            }).trim();
        } catch {
            fail('QUOTA_ADJUDICATION_SOURCE_UNAVAILABLE', `unable to verify ${label} from the trusted runtime Git checkout`);
        }
    };
    const resolveRevision = (revision, label) => runGit(['rev-parse', '--verify', '--end-of-options', revision], label);
    if (!testOnlySourceBinding) {
        let requestedRoot;
        let gitRoot;
        try {
            requestedRoot = fs.realpathSync.native(resolvedRepoRoot);
            gitRoot = fs.realpathSync.native(runGit(['rev-parse', '--show-toplevel'], 'runtime Git root'));
        } catch {
            fail('QUOTA_ADJUDICATION_SOURCE_UNAVAILABLE', 'trusted runtime Git checkout root is unavailable');
        }
        if (requestedRoot !== gitRoot) fail('QUOTA_ADJUDICATION_SOURCE_MISMATCH', 'runtime source path is not the Git worktree being verified');
        const status = runGit(['status', '--porcelain=v1', '--untracked-files=all'], 'runtime Git cleanliness');
        if (status !== '') fail('QUOTA_ADJUDICATION_SOURCE_DIRTY', 'trusted runtime Git checkout has index or worktree changes');
        const indexFlags = runGit(['ls-files', '-v', '-z'], 'runtime Git index flags');
        const hiddenTrackedState = indexFlags
            .split('\0')
            .filter(Boolean)
            .some(entry => /^[a-zS]/.test(entry));
        if (hiddenTrackedState) fail('QUOTA_ADJUDICATION_SOURCE_DIRTY', 'trusted runtime Git checkout has hidden assume-unchanged or skip-worktree state');
    }
    const sourceMainSha = resolveRevision('HEAD^{commit}', 'runtime commit');
    const sourceMainTreeSha = resolveRevision('HEAD^{tree}', 'runtime tree');
    assertGitObjectSha(sourceMainSha, 'runtime source main SHA');
    assertGitObjectSha(sourceMainTreeSha, 'runtime source main tree SHA');
    if (!testOnlySourceBinding) {
        const trustedMainSha = resolveRevision('refs/remotes/origin/main^{commit}', 'trusted origin/main commit');
        const trustedMainTreeSha = resolveRevision('refs/remotes/origin/main^{tree}', 'trusted origin/main tree');
        if (sourceMainSha !== trustedMainSha || sourceMainTreeSha !== trustedMainTreeSha) {
            fail('QUOTA_ADJUDICATION_SOURCE_MISMATCH', 'runtime source commit/tree does not exactly match trusted origin/main');
        }
    }
    return Object.freeze({ source_main_sha: sourceMainSha, source_main_tree_sha: sourceMainTreeSha });
}

function requireExpectedStageDGitSourceBinding({ expectedSourceMainSha, expectedSourceMainTreeSha, testRuntimeAuthorization = null } = {}) {
    if (typeof expectedSourceMainSha !== 'string' || typeof expectedSourceMainTreeSha !== 'string') {
        fail('QUOTA_ADJUDICATION_SOURCE_MISMATCH', 'quota adjudication admission requires the trusted runtime Git source binding');
    }
    assertGitObjectSha(expectedSourceMainSha, 'expected source main SHA');
    assertGitObjectSha(expectedSourceMainTreeSha, 'expected source main tree SHA');
    const runtimeSource = resolveStageDGitSourceBinding({ testRuntimeAuthorization });
    if (expectedSourceMainSha !== runtimeSource.source_main_sha || expectedSourceMainTreeSha !== runtimeSource.source_main_tree_sha) {
        fail('QUOTA_ADJUDICATION_SOURCE_MISMATCH', 'expected source main commit/tree does not match the trusted runtime Git checkout');
    }
    return runtimeSource;
}

function isDirectChild(parent, child) {
    return path.dirname(path.resolve(child)) === path.resolve(parent);
}

function readStageDControlledAuthorization({ authorizationArtifactPath, ledgerRoot, runLockTrustRoot } = {}) {
    if (typeof authorizationArtifactPath !== 'string' || !authorizationArtifactPath.trim()) fail('INVALID_AUTHORIZATION', 'authorizationArtifactPath is required');
    if (typeof ledgerRoot !== 'string' || !ledgerRoot.trim()) fail('INVALID_AUTHORIZATION', 'ledgerRoot is required for authorization binding');
    const trustDescriptor = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot);
    try {
        const resolvedPath = path.resolve(authorizationArtifactPath);
        if (!isDirectChild(trustDescriptor.path, resolvedPath)) fail('UNTRUSTED_AUTHORIZATION', 'authorization artifact must be a direct child of the external runtime trust root');
        const observed = readRegularFileBytes(scopedPath(trustDescriptor.fd, path.basename(resolvedPath)), 'Stage D controlled authorization', { immutable: true });
        const authorization = parseCanonicalJsonBytes(observed.bytes, 'Stage D controlled authorization');
        if (observed.stat.uid !== process.getuid?.() && observed.stat.uid !== 0) fail('UNTRUSTED_AUTHORIZATION', 'authorization artifact owner is not the runtime user or root');
        return Object.freeze({
            path: resolvedPath,
            authorization: Object.freeze(authorization),
            authorization_sha256: sha256Text(observed.bytes),
            trust_identity: trustDescriptor.identity,
        });
    } finally {
        closeDirectoryDescriptor(trustDescriptor);
    }
}

function sha256RegularFile(filePath, label) {
    return sha256Text(readRegularFileBytes(filePath, label, { immutable: true }).bytes);
}

function controlledAuthorizationScope(authorization) {
    return Object.freeze({
        mission: authorization.mission,
        provider: authorization.provider,
        configured_markets: [...authorization.configured_markets],
        configured_regions: [...authorization.configured_regions],
        max_provider_requests: authorization.max_provider_requests,
        expected_request_cost_credits: authorization.expected_request_cost_credits,
        accounting_epoch_id: authorization.accounting_epoch_id,
        authority_pre_head: authorization.authority_pre_head,
        authority_pre_state_hash: authorization.authority_pre_state_hash,
        authority_pre_observation_count: authorization.authority_pre_observation_count,
        authority_pre_store_sha256: authorization.authority_pre_store_sha256,
        authority_pre_allocation_authority_sha256: authorization.authority_pre_allocation_authority_sha256,
        quota_config_sha256: authorization.quota_config_sha256,
        quota_adjudication_sha256: authorization.quota_adjudication_sha256,
        ...(authorization.forward_accounting ? { forward_accounting: authorization.forward_accounting } : {}),
        ...(authorization.continuation ? { continuation: authorization.continuation } : {}),
        ...(authorization.next_period ? { next_period: authorization.next_period } : {}),
        fixture_universe_raw_sha256: authorization.fixture_universe_raw_sha256,
        run_id: authorization.run_id,
        request_id: authorization.request_id,
    });
}

function validateForwardAuthorizationBinding(value) {
    assertExactKeys(value, [
        'opening_file', 'opening_sha256', 'account_file', 'history_file', 'checkpoint_file', 'checkpoint_sha256',
        'account_identity_sha256', 'prior_ledger_root', 'prior_ledger_identity', 'ledger_root', 'ledger_identity',
        'trust_root', 'trust_identity', 'consumption_inventory_sha256',
    ], 'Stage D forward authorization binding');
    for (const field of ['opening_sha256', 'checkpoint_sha256', 'account_identity_sha256', 'consumption_inventory_sha256']) assertSha256(value[field], field);
    for (const field of ['opening_file', 'account_file', 'history_file', 'checkpoint_file']) {
        const filename = value[field];
        if (typeof filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.json$/.test(filename)) {
            fail('INVALID_AUTHORIZATION', `${field} must be a simple JSON filename within the runtime trust root`);
        }
    }
    for (const field of ['prior_ledger_root', 'ledger_root', 'trust_root']) {
        const root = value[field];
        if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) {
            fail('INVALID_AUTHORIZATION', `${field} must be a normalized absolute directory path`);
        }
    }
    for (const field of ['prior_ledger_identity', 'ledger_identity', 'trust_identity']) {
        assertDirectoryIdentityRecord(value[field], field);
    }
    const relative = path.relative(value.prior_ledger_root, value.ledger_root);
    const reverse = path.relative(value.ledger_root, value.prior_ledger_root);
    const outside = item => item === '..' || item.startsWith(`..${path.sep}`);
    if (!outside(relative) || !outside(reverse) || sameDirectoryIdentity(value.prior_ledger_identity, value.ledger_identity)) {
        fail('INVALID_AUTHORIZATION', 'forward and prior ledger roots must be separate physical directories');
    }
}

function isForwardAuthorization(authorization) {
    return authorization?.schema_version === FORWARD_AUTHORIZATION_SCHEMA_VERSION || needsTerminalGeneration(authorization);
}

function isContinuation(authorization) {
    return authorization?.schema_version === CONTINUATION_AUTHORIZATION_SCHEMA_VERSION;
}

function isNextPeriod(authorization) {
    return authorization?.schema_version === NEXT_PERIOD_AUTHORIZATION_SCHEMA_VERSION;
}

function needsTerminalGeneration(authorization) {
    return isContinuation(authorization) || isNextPeriod(authorization);
}

function validateNextPeriodBinding(binding) {
    const files = ['previous_authorization_file', 'previous_quota_file', 'account_file'];
    const digests = ['previous_authorization_sha256', 'previous_fence_sha256', 'previous_consumption_sha256', 'previous_receipt_sha256', 'account_sha256'];
    assertExactKeys(binding, [...files, ...digests], 'Stage D next period');
    for (const field of digests) assertSha256(binding[field], field);
    if (files.some(field => typeof binding[field] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.json$/.test(binding[field]))) {
        fail('INVALID_AUTHORIZATION', 'next-period records must be simple JSON filenames');
    }
}

function validateContinuationBinding(binding) {
    assertExactKeys(binding, [
        'activation_sha256', 'first_authorization_id', 'first_consumption_sha256', 'first_receipt_sha256',
        'account_file', 'account_sha256',
    ], 'Stage D continuation');
    for (const field of ['activation_sha256', 'first_consumption_sha256', 'first_receipt_sha256', 'account_sha256']) {
        assertSha256(binding[field], field);
    }
    if (typeof binding.first_authorization_id !== 'string' || !/^sda_[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(binding.first_authorization_id) ||
        typeof binding.account_file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.json$/.test(binding.account_file)) {
        fail('INVALID_AUTHORIZATION', 'continuation first authorization ID or account filename is invalid');
    }
}

// eslint-disable-next-line complexity -- controlled authorization validates each immutable scope field independently.
function validateStageDControlledAuthorization({ authorization, authoritySnapshot, authorityRoot, allocationArtifactPath, ledger, quotaConfig, quotaConfigSha256, quotaAdjudicationSha256, fixtureUniverseRawSha256, now } = {}) {
    const forward = isForwardAuthorization(authorization);
    assertExactKeys(
        authorization,
        [
            'schema_version',
            'authorization_id',
            'authorization_status',
            'mission',
            'provider',
            'configured_markets',
            'configured_regions',
            'max_provider_requests',
            'expected_request_cost_credits',
            'accounting_epoch_id',
            'authority_pre_head',
            'authority_pre_state_hash',
            'authority_pre_observation_count',
            'authority_pre_store_sha256',
            'authority_pre_allocation_authority_sha256',
            'quota_config_sha256',
            'quota_adjudication_sha256',
            'fixture_universe_raw_sha256',
            'run_id',
            'request_id',
            'issued_at',
            'expires_at',
            ...(forward ? ['forward_accounting'] : []),
            ...(isContinuation(authorization) ? ['continuation'] : []),
            ...(isNextPeriod(authorization) ? ['next_period'] : []),
        ],
        'Stage D controlled authorization'
    );
    if ((!forward && authorization.schema_version !== CONTROLLED_AUTHORIZATION_SCHEMA_VERSION) || authorization.authorization_status !== CONTROLLED_AUTHORIZATION_STATUS) fail('INVALID_AUTHORIZATION', 'controlled authorization schema or approval status is invalid');
    if (forward) {
        validateForwardAuthorizationBinding(authorization.forward_accounting);
        if (isContinuation(authorization)) validateContinuationBinding(authorization.continuation);
        if (isNextPeriod(authorization)) validateNextPeriodBinding(authorization.next_period);
        if (authorization.quota_adjudication_sha256 !== null) fail('INVALID_AUTHORIZATION', 'forward accounting cannot consume a prior quota adjudication');
    }
    if (!/^sda_[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(authorization.authorization_id)) fail('INVALID_AUTHORIZATION', 'authorization_id is invalid');
    if (authorization.mission !== CONTROLLED_AUTHORIZATION_MISSION || authorization.provider !== PROVIDER) fail('INVALID_AUTHORIZATION', 'authorization mission or provider scope is invalid');
    if (stableStringify(authorization.configured_markets) !== stableStringify(CONFIGURED_MARKETS) || stableStringify(authorization.configured_regions) !== stableStringify(CONFIGURED_REGIONS)) fail('INVALID_AUTHORIZATION', 'authorization market or region scope is invalid');
    if (authorization.max_provider_requests !== MAX_PROVIDER_REQUESTS_PER_CYCLE || authorization.expected_request_cost_credits !== EXPECTED_REQUEST_COST_CREDITS) fail('INVALID_AUTHORIZATION', 'authorization request scope is not bounded to one expected credit');
    assertToken(authorization.accounting_epoch_id, 'authorization.accounting_epoch_id');
    if (!/^tx_[a-f0-9]{64}$/.test(authorization.authority_pre_head || '') || !/^[a-f0-9]{64}$/.test(authorization.authority_pre_state_hash || '')) fail('INVALID_AUTHORIZATION', 'authorization authority pre-state is invalid');
    assertNonNegativeInteger(authorization.authority_pre_observation_count, 'authorization.authority_pre_observation_count');
    assertSha256(authorization.authority_pre_store_sha256, 'authorization.authority_pre_store_sha256');
    assertSha256(authorization.authority_pre_allocation_authority_sha256, 'authorization.authority_pre_allocation_authority_sha256');
    assertSha256(authorization.quota_config_sha256, 'authorization.quota_config_sha256');
    if (authorization.quota_adjudication_sha256 !== null) assertSha256(authorization.quota_adjudication_sha256, 'authorization.quota_adjudication_sha256');
    assertSha256(authorization.fixture_universe_raw_sha256, 'authorization.fixture_universe_raw_sha256');
    assertToken(authorization.run_id, 'authorization.run_id');
    assertToken(authorization.request_id, 'authorization.request_id');
    assertUtc(authorization.issued_at, 'authorization.issued_at');
    assertUtc(authorization.expires_at, 'authorization.expires_at');
    assertUtc(now, 'authorization validation time');
    const issuedAt = Date.parse(authorization.issued_at);
    const expiresAt = Date.parse(authorization.expires_at);
    const currentAt = Date.parse(now);
    if (expiresAt <= issuedAt || expiresAt - issuedAt > CONTROLLED_AUTHORIZATION_MAX_LIFETIME_MS) fail('INVALID_AUTHORIZATION', 'authorization lifetime is invalid or unbounded');
    if (currentAt < issuedAt || currentAt >= expiresAt) fail('STAGE_D_AUTHORIZATION_EXPIRED', 'controlled authorization is not currently valid');
    if (authorization.accounting_epoch_id !== ledger?.epoch?.epoch_id) fail('AUTHORIZATION_EPOCH_MISMATCH', 'authorization accounting epoch does not match the durable ledger');
    if (authorization.authority_pre_head !== authoritySnapshot?.head_transaction_id || authorization.authority_pre_state_hash !== authoritySnapshot?.state_hash || authorization.authority_pre_observation_count !== authoritySnapshot?.observations?.length) fail('AUTHORIZATION_AUTHORITY_PRESTATE_MISMATCH', 'authorization authority pre-state does not match the fresh authority snapshot');
    const resolvedAuthorityRoot = path.resolve(authorityRoot);
    const resolvedAllocationPath = path.resolve(allocationArtifactPath);
    if (authorization.authority_pre_store_sha256 !== sha256RegularFile(path.join(resolvedAuthorityRoot, 'STORE.json'), 'Stage D authority STORE.json')) fail('AUTHORIZATION_AUTHORITY_PRESTATE_MISMATCH', 'authorization STORE hash does not match the authority root');
    if (authorization.authority_pre_allocation_authority_sha256 !== sha256RegularFile(resolvedAllocationPath, 'Stage D allocation authority')) fail('AUTHORIZATION_AUTHORITY_PRESTATE_MISMATCH', 'authorization allocation authority hash does not match the authority root');
    if (authorization.quota_config_sha256 !== quotaConfigSha256) fail('AUTHORIZATION_QUOTA_MISMATCH', 'authorization quota configuration hash does not match the supplied governed configuration');
    if (authorization.quota_adjudication_sha256 !== quotaAdjudicationSha256) fail('AUTHORIZATION_QUOTA_ADJUDICATION_MISMATCH', 'authorization quota adjudication hash does not match the supplied governed artifact');
    if (ledger.requests.some(request => request.error_classification === 'PROVIDER_QUOTA_RECONCILIATION_FAILED') && authorization.quota_adjudication_sha256 === null) fail('AUTHORIZATION_QUOTA_ADJUDICATION_REQUIRED', 'an unresolved provider quota divergence requires a bound quota adjudication artifact');
    if (authorization.fixture_universe_raw_sha256 !== fixtureUniverseRawSha256) fail('AUTHORIZATION_FIXTURE_UNIVERSE_MISMATCH', 'authorization fixture-universe RAW hash does not match the supplied replay input');
    const validatedQuota = validateQuotaConfiguration(quotaConfig, { now });
    if (validatedQuota.provider !== authorization.provider || validatedQuota.expected_request_cost_credits !== authorization.expected_request_cost_credits || validatedQuota.max_provider_requests_per_cycle !== authorization.max_provider_requests || validatedQuota.max_requests_per_stage_d_run !== authorization.max_provider_requests) fail('AUTHORIZATION_QUOTA_MISMATCH', 'authorization does not bind the governed one-request quota configuration');
    return Object.freeze({
        authorization,
        scope: controlledAuthorizationScope(authorization),
        scope_sha256: sha256Text(stableStringify(controlledAuthorizationScope(authorization))),
    });
}

function controlledAuthorizationMarkerName(authorization) {
    return `${CONTROLLED_AUTHORIZATION_CONSUMPTION_FILE_PREFIX}${authorization.authorization_id}.json`;
}

function consumeStageDControlledAuthorization({ authorizationRecord, ledgerRoot, runLockTrustRoot, consumedAt } = {}) {
    assertPlainObject(authorizationRecord, 'authorizationRecord');
    const { authorization, scope, scope_sha256, authorization_sha256 } = authorizationRecord;
    const trustDescriptor = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot, authorizationRecord.trust_identity);
    const markerName = controlledAuthorizationMarkerName(authorization);
    try {
        writeExclusiveImmutable(
            scopedPath(trustDescriptor.fd, markerName),
            {
                schema_version: 'footballprediction-stage-d-controlled-initialization-consumption/v2',
                authorization_id: authorization.authorization_id,
                authorization_sha256,
                scope_sha256,
                mission: scope.mission,
                provider: scope.provider,
                market: scope.configured_markets[0],
                region: scope.configured_regions[0],
                max_provider_requests: scope.max_provider_requests,
                expected_request_cost_credits: scope.expected_request_cost_credits,
                accounting_epoch_id: scope.accounting_epoch_id,
                authority_pre_head: scope.authority_pre_head,
                quota_adjudication_sha256: scope.quota_adjudication_sha256,
                run_id: scope.run_id,
                request_id: scope.request_id,
                consumed_at: consumedAt,
            },
            'Stage D controlled authorization consumption marker',
            { directoryFd: trustDescriptor.fd },
        );
    } catch (error) {
        if (error?.code === 'EEXIST') fail('STAGE_D_AUTHORIZATION_REPLAY', 'controlled authorization has already been consumed');
        throw error;
    } finally {
        closeDirectoryDescriptor(trustDescriptor);
    }
    return Object.freeze({ marker_name: markerName, scope_sha256 });
}

function assertStageDAuthorityPreState({ authoritySnapshot, authorityRoot, allocationArtifactPath, expected } = {}) {
    assertExactKeys(expected, ['head_transaction_id', 'state_hash', 'observation_count', 'store_sha256', 'allocation_authority_sha256'], 'Stage D authority pre-state expectation');
    if (expected.head_transaction_id !== authoritySnapshot?.head_transaction_id || expected.state_hash !== authoritySnapshot?.state_hash || expected.observation_count !== authoritySnapshot?.observations?.length) fail('AUTHORIZATION_AUTHORITY_PRESTATE_MISMATCH', 'authority changed after controlled authorization validation');
    if (expected.store_sha256 !== sha256RegularFile(path.join(path.resolve(authorityRoot), 'STORE.json'), 'Stage D authority STORE.json') || expected.allocation_authority_sha256 !== sha256RegularFile(path.resolve(allocationArtifactPath), 'Stage D allocation authority')) fail('AUTHORIZATION_AUTHORITY_PRESTATE_MISMATCH', 'authority artifact hash changed after controlled authorization validation');
}

function fsyncDirectory(directory) {
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function writeExclusiveImmutable(filePath, value, label, { directoryFd = null } = {}) {
    return writeExclusiveBytes(filePath, canonicalBytes(value), label, { directoryFd });
}

function writeExclusiveBytes(filePath, bytes, label, { directoryFd = null, mode = 0o400 } = {}) {
    let fd;
    try {
        fd = fs.openSync(
            filePath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
            mode
        );
        const data = Buffer.from(bytes, 'utf8');
        let offset = 0;
        while (offset < data.length) {
            const written = fs.writeSync(fd, data, offset, data.length - offset);
            if (!Number.isInteger(written) || written <= 0) fail('SHORT_WRITE', `${label} short write`);
            offset += written;
        }
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
    if (directoryFd === null) fsyncDirectory(path.dirname(filePath));
    else fsyncDirectoryFd(directoryFd);
}

function createEpochId({ startedAt, authorityHead, authorityStateHash }) {
    return `sde_${sha256Text(`${EPOCH_SCHEMA_VERSION}\u0000${startedAt}\u0000${authorityHead}\u0000${authorityStateHash}`)}`;
}

function validateEpoch(value) {
    assertExactKeys(
        value,
        [
            'schema_version',
            'epoch_id',
            'started_at',
            'start_authority_head',
            'start_authority_state_hash',
            'historical_pre_epoch_request_total',
            'historical_pre_epoch_exact_total',
            'genesis_entry_hash',
        ],
        'request accounting epoch'
    );
    if (value.schema_version !== EPOCH_SCHEMA_VERSION) fail('INVALID_EPOCH', 'request accounting epoch schema is invalid');
    assertToken(value.epoch_id, 'epoch_id');
    assertUtc(value.started_at, 'epoch started_at');
    if (!/^tx_[a-f0-9]{64}$/.test(value.start_authority_head || '')) fail('INVALID_EPOCH', 'epoch authority head is invalid');
    if (!/^[a-f0-9]{64}$/.test(value.start_authority_state_hash || '')) fail('INVALID_EPOCH', 'epoch authority state hash is invalid');
    if (value.historical_pre_epoch_request_total !== HISTORICAL_PRE_EPOCH_REQUEST_TOTAL) {
        fail('INVALID_EPOCH', 'historical pre-epoch lower bound must be preserved');
    }
    if (value.historical_pre_epoch_exact_total !== HISTORICAL_PRE_EPOCH_EXACT_TOTAL) {
        fail('INVALID_EPOCH', 'historical pre-epoch uncertainty must be preserved');
    }
    const unsigned = { ...value };
    delete unsigned.genesis_entry_hash;
    if (value.genesis_entry_hash !== sha256Text(stableStringify(unsigned))) fail('INVALID_EPOCH', 'epoch genesis hash is invalid');
    return Object.freeze({ ...value });
}

function initializeRequestAccountingEpoch({ ledgerRoot, authoritySnapshot, startedAt, epochId } = {}) {
    if (typeof ledgerRoot !== 'string' || !ledgerRoot.trim()) fail('INVALID_EPOCH', 'ledgerRoot is required');
    assertPlainObject(authoritySnapshot, 'authoritySnapshot');
    if (!/^tx_[a-f0-9]{64}$/.test(authoritySnapshot.head_transaction_id || '')) {
        fail('INVALID_EPOCH', 'an existing canonical authority head is required');
    }
    if (!/^[a-f0-9]{64}$/.test(authoritySnapshot.state_hash || '')) fail('INVALID_EPOCH', 'canonical authority state hash is required');
    assertUtc(startedAt, 'epoch startedAt');
    const root = path.resolve(ledgerRoot);
    const parentDescriptor = openDirectoryDescriptor(path.dirname(root), 'request ledger parent');
    let rootDescriptor;
    let entriesDescriptor;
    try {
        rootDescriptor = ensureChildDirectoryDescriptor(parentDescriptor, path.basename(root), 'request ledger root');
        entriesDescriptor = ensureChildDirectoryDescriptor(rootDescriptor, ENTRY_DIRECTORY, 'request ledger entries directory');
    } catch (error) {
        closeDirectoryDescriptor(entriesDescriptor);
        closeDirectoryDescriptor(rootDescriptor);
        closeDirectoryDescriptor(parentDescriptor);
        throw error;
    }
    try {
        const epochPath = scopedPath(rootDescriptor.fd, EPOCH_FILE);
        const id = epochId || createEpochId({
            startedAt,
            authorityHead: authoritySnapshot.head_transaction_id,
            authorityStateHash: authoritySnapshot.state_hash,
        });
        assertToken(id, 'epoch_id');
        const unsigned = {
            schema_version: EPOCH_SCHEMA_VERSION,
            epoch_id: id,
            started_at: startedAt,
            start_authority_head: authoritySnapshot.head_transaction_id,
            start_authority_state_hash: authoritySnapshot.state_hash,
            historical_pre_epoch_request_total: HISTORICAL_PRE_EPOCH_REQUEST_TOTAL,
            historical_pre_epoch_exact_total: HISTORICAL_PRE_EPOCH_EXACT_TOTAL,
        };
        const epoch = { ...unsigned, genesis_entry_hash: sha256Text(stableStringify(unsigned)) };
        if (fs.existsSync(epochPath)) {
            const existing = validateEpoch(readCanonicalJson(epochPath, 'request accounting epoch'));
            if (stableStringify(existing) !== stableStringify(epoch)) fail('EPOCH_ALREADY_EXISTS', 'request accounting epoch already exists with different content');
            return existing;
        }
        writeExclusiveImmutable(epochPath, epoch, 'request accounting epoch', { directoryFd: rootDescriptor.fd });
        return validateEpoch(readCanonicalJson(epochPath, 'request accounting epoch'));
    } finally {
        closeDirectoryDescriptor(entriesDescriptor);
        closeDirectoryDescriptor(rootDescriptor);
        closeDirectoryDescriptor(parentDescriptor);
    }
}

function validateProviderQuotaRecord(value) {
    assertExactKeys(
        value,
        [
            'raw_headers',
            'reported_used',
            'reported_remaining',
            'reported_last_cost',
            'expected_request_cost_credits',
            'reconciliation_status',
        ],
        'provider quota reconciliation record'
    );
    assertPlainObject(value.raw_headers, 'provider quota raw_headers');
    for (const [key, rawValue] of Object.entries(value.raw_headers)) {
        if (!PROVIDER_QUOTA_HEADER_PATTERN.test(key) || typeof rawValue !== 'string' || !/^\d{1,32}$/.test(rawValue)) {
            fail('INVALID_PROVIDER_QUOTA_HEADERS', 'provider quota raw header evidence is invalid');
        }
    }
    for (const header of REQUIRED_QUOTA_HEADERS) {
        if (!Object.prototype.hasOwnProperty.call(value.raw_headers, header)) {
            fail('INVALID_PROVIDER_QUOTA_HEADERS', `provider quota header ${header} is missing`);
        }
        if (!/^\d{1,32}$/.test(value.raw_headers[header])) {
            fail('INVALID_PROVIDER_QUOTA_HEADERS', `provider quota header ${header} must be a non-negative integer`);
        }
    }
    for (const field of ['reported_used', 'reported_remaining', 'reported_last_cost', 'expected_request_cost_credits']) {
        assertNonNegativeInteger(value[field], `provider quota ${field}`);
    }
    if (value.reported_used !== Number(value.raw_headers['x-requests-used'])) {
        fail('INVALID_PROVIDER_QUOTA_HEADERS', 'provider reported used value does not bind to raw header evidence');
    }
    if (value.reported_remaining !== Number(value.raw_headers['x-requests-remaining'])) {
        fail('INVALID_PROVIDER_QUOTA_HEADERS', 'provider reported remaining value does not bind to raw header evidence');
    }
    if (value.reported_last_cost !== Number(value.raw_headers['x-requests-last'])) {
        fail('INVALID_PROVIDER_QUOTA_HEADERS', 'provider reported last cost does not bind to raw header evidence');
    }
    if (value.reconciliation_status !== 'RECONCILED') fail('INVALID_PROVIDER_QUOTA_HEADERS', 'provider quota reconciliation status is invalid');
    return Object.freeze({
        ...value,
        raw_headers: Object.freeze({ ...value.raw_headers }),
    });
}

function validateRequestRecord(record) {
    assertExactKeys(
        record,
        [
            'request_id',
            'run_id',
            'provider',
            'market_scope',
            'created_at',
            'transmission_state',
            'transmitted_at',
            'response_received_at',
            'terminal_state',
            'quota_units_charged_or_assumed',
            'receipt_evidence_reference',
            'error_classification',
            'provider_quota',
        ],
        'request ledger record'
    );
    assertToken(record.request_id, 'request_id');
    assertToken(record.run_id, 'run_id');
    if (record.provider !== PROVIDER || record.market_scope !== MARKET_SCOPE) fail('INVALID_REQUEST', 'provider or market scope is invalid');
    assertUtc(record.created_at, 'request created_at');
    if (!['TRANSMISSION_NOT_STARTED', 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED'].includes(record.transmission_state)) {
        fail('INVALID_REQUEST', 'transmission_state is invalid');
    }
    assertUtc(record.transmitted_at, 'transmitted_at', true);
    assertUtc(record.response_received_at, 'response_received_at', true);
    if (record.terminal_state !== null && !TERMINAL_STATES.has(record.terminal_state)) fail('INVALID_REQUEST', 'terminal_state is invalid');
    assertNonNegativeInteger(record.quota_units_charged_or_assumed, 'quota_units_charged_or_assumed');
    for (const field of ['receipt_evidence_reference', 'error_classification']) {
        if (record[field] !== null && (typeof record[field] !== 'string' || !record[field].trim())) {
            fail('INVALID_REQUEST', `${field} is invalid`);
        }
    }
    if (record.provider_quota !== null) validateProviderQuotaRecord(record.provider_quota);
    return Object.freeze({ ...record, provider_quota: record.provider_quota === null ? null : validateProviderQuotaRecord(record.provider_quota) });
}

function intentRecord({ requestId, runId, createdAt }) {
    return validateRequestRecord({
        request_id: requestId,
        run_id: runId,
        provider: PROVIDER,
        market_scope: MARKET_SCOPE,
        created_at: createdAt,
        transmission_state: 'TRANSMISSION_NOT_STARTED',
        transmitted_at: null,
        response_received_at: null,
        terminal_state: null,
        quota_units_charged_or_assumed: 0,
        receipt_evidence_reference: null,
        error_classification: null,
        provider_quota: null,
    });
}

// eslint-disable-next-line complexity -- every possible provider-spend state is intentionally enumerated.
function validateTransition(previous, eventType, record) {
    validateRequestRecord(record);
    if (!previous) {
        if (eventType !== 'REQUEST_INTENT' || record.transmission_state !== 'TRANSMISSION_NOT_STARTED' || record.terminal_state !== null) {
            fail('INVALID_LEDGER_TRANSITION', 'request ledger must begin with intent before transmission');
        }
        return;
    }
    if (previous.terminal_state !== null) fail('INVALID_LEDGER_TRANSITION', 'terminal request ledger record cannot transition');
    for (const field of ['request_id', 'run_id', 'provider', 'market_scope', 'created_at']) {
        if (previous[field] !== record[field]) fail('INVALID_LEDGER_TRANSITION', `${field} cannot change across ledger transitions`);
    }
    if (eventType === 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED') {
        if (
            previous.transmission_state !== 'TRANSMISSION_NOT_STARTED' ||
            record.transmission_state !== 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED' ||
            record.transmitted_at === null ||
            record.terminal_state !== null ||
            record.quota_units_charged_or_assumed < 1 ||
            record.provider_quota !== null
        ) fail('INVALID_LEDGER_TRANSITION', 'transmission start must durably consume quota before transport');
        if (Date.parse(record.transmitted_at) < Date.parse(previous.created_at)) {
            fail('INVALID_LEDGER_TRANSITION', 'transmission cannot precede request intent');
        }
        return;
    }
    if (!['RESPONSE_RECEIVED', 'HTTP_FAILURE_AFTER_TRANSMISSION', 'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION', 'POST_RESPONSE_PROCESSING_FAILURE'].includes(eventType)) {
        if (eventType === 'CANCELLED_BEFORE_TRANSMISSION' && previous.transmission_state === 'TRANSMISSION_NOT_STARTED' && record.transmission_state === 'TRANSMISSION_NOT_STARTED' && record.terminal_state === eventType && record.quota_units_charged_or_assumed === 0) return;
        fail('INVALID_LEDGER_TRANSITION', 'ledger event is not a permitted request transition');
    }
    if (
        previous.transmission_state !== 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED' ||
        record.transmission_state !== 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED' ||
        record.terminal_state !== eventType ||
        record.quota_units_charged_or_assumed < 1
    ) fail('INVALID_LEDGER_TRANSITION', 'post-transmission outcome must remain consumed');
    if (eventType === 'RESPONSE_RECEIVED' && record.response_received_at === null) {
        fail('INVALID_LEDGER_TRANSITION', 'response terminal state requires response_received_at');
    }
    if (eventType === 'RESPONSE_RECEIVED' && record.provider_quota === null) {
        fail('PROVIDER_QUOTA_RECONCILIATION_REQUIRED', 'successful provider responses require quota header reconciliation');
    }
    if (eventType === 'POST_RESPONSE_PROCESSING_FAILURE' && record.error_classification === null) {
        fail('INVALID_LEDGER_TRANSITION', 'post-response processing failure requires an error classification');
    }
    if (record.response_received_at !== null && Date.parse(record.response_received_at) < Date.parse(previous.transmitted_at)) {
        fail('INVALID_LEDGER_TRANSITION', 'response cannot precede transmission');
    }
}

function validateEntry(value, { expectedSequence, previousHash, requests }) {
    assertExactKeys(value, ['schema_version', 'sequence', 'event_id', 'recorded_at', 'previous_entry_hash', 'event_type', 'request', 'entry_hash'], 'request ledger entry');
    if (value.schema_version !== LEDGER_SCHEMA_VERSION) fail('INVALID_LEDGER', 'request ledger schema is invalid');
    if (value.sequence !== expectedSequence) fail('INVALID_LEDGER', 'request ledger sequence is invalid');
    assertToken(value.event_id, 'event_id');
    assertUtc(value.recorded_at, 'recorded_at');
    if (value.previous_entry_hash !== previousHash) fail('TAMPERED_LEDGER', 'request ledger hash chain is broken');
    if (!EVENT_TYPES.has(value.event_type)) fail('INVALID_LEDGER', 'request ledger event type is invalid');
    const previous = requests.get(value.request?.request_id);
    if (value.event_type === 'REQUEST_INTENT' && previous) fail('DUPLICATE_REQUEST_ID', 'duplicate request_id is rejected');
    if (value.event_type !== 'REQUEST_INTENT' && !previous) fail('INVALID_LEDGER_TRANSITION', 'request transition has no intent');
    validateTransition(previous, value.event_type, value.request);
    const unsigned = { ...value };
    delete unsigned.entry_hash;
    if (value.entry_hash !== sha256Text(stableStringify(unsigned))) fail('TAMPERED_LEDGER', 'request ledger entry hash is invalid');
    requests.set(value.request.request_id, validateRequestRecord(value.request));
    return Object.freeze({ ...value, request: Object.freeze({ ...value.request }) });
}

function readRequestLedger({ ledgerRoot, expectedRootIdentity = null } = {}) {
    if (typeof ledgerRoot !== 'string' || !ledgerRoot.trim()) fail('INVALID_LEDGER', 'ledgerRoot is required');
    const rootDescriptor = openTrustedDirectoryDescriptor(path.resolve(ledgerRoot), 'request ledger root', expectedRootIdentity);
    const root = rootDescriptor.path;
    let entriesDescriptor;
    try {
        entriesDescriptor = openChildDirectoryDescriptor(rootDescriptor.fd, ENTRY_DIRECTORY, 'request ledger entries directory');
        const epoch = validateEpoch(readCanonicalJson(scopedPath(rootDescriptor.fd, EPOCH_FILE), 'request accounting epoch'));
        const names = fs.readdirSync(path.join(DIRECTORY_FD_ROOT, String(entriesDescriptor.fd))).sort();
        if (names.some(name => !/^\d{12}\.json$/.test(name))) fail('INVALID_LEDGER', 'request ledger entry filename is invalid');
        const requests = new Map();
        const entries = [];
        let previousHash = epoch.genesis_entry_hash;
        for (const [index, name] of names.entries()) {
            const entry = validateEntry(readCanonicalJson(scopedPath(entriesDescriptor.fd, name), `request ledger entry ${name}`), {
                expectedSequence: index + 1,
                previousHash,
                requests,
            });
            if (name !== `${String(entry.sequence).padStart(12, '0')}.json`) fail('INVALID_LEDGER', 'request ledger filename does not bind sequence');
            previousHash = entry.entry_hash;
            entries.push(entry);
        }
        return Object.freeze({
            root,
            root_identity: rootDescriptor.identity,
            entries_root: path.join(root, ENTRY_DIRECTORY),
            entries_identity: entriesDescriptor.identity,
            epoch,
            entries: Object.freeze(entries),
            requests: Object.freeze([...requests.values()].sort((left, right) => left.request_id.localeCompare(right.request_id))),
            last_entry_hash: previousHash,
        });
    } finally {
        closeDirectoryDescriptor(entriesDescriptor);
        closeDirectoryDescriptor(rootDescriptor);
    }
}

function validateRunLockGeneration(value) {
    assertExactKeys(value, [
        'schema_version',
        'operation_root',
        'operation_identity',
        'ledger_root',
        'ledger_identity',
        'epoch_id',
        'epoch_genesis_hash',
        'entry_count',
        'last_entry_hash',
        'generation_hash',
    ], 'Stage D ledger generation anchor');
    if (value.schema_version !== RUN_LOCK_GENERATION_SCHEMA_VERSION) fail('INVALID_LEDGER_GENERATION', 'ledger generation schema is invalid');
    if (typeof value.operation_root !== 'string' || !path.isAbsolute(value.operation_root)) fail('INVALID_LEDGER_GENERATION', 'ledger generation operation_root is invalid');
    for (const field of ['operation_identity', 'ledger_identity']) assertDirectoryIdentityRecord(value[field], `ledger generation ${field}`);
    if (typeof value.ledger_root !== 'string' || !path.isAbsolute(value.ledger_root)) fail('INVALID_LEDGER_GENERATION', 'ledger generation ledger_root is invalid');
    assertToken(value.epoch_id, 'ledger generation epoch_id');
    if (!/^[a-f0-9]{64}$/.test(value.epoch_genesis_hash || '') || !/^[a-f0-9]{64}$/.test(value.last_entry_hash || '')) {
        fail('INVALID_LEDGER_GENERATION', 'ledger generation hashes are invalid');
    }
    assertNonNegativeInteger(value.entry_count, 'ledger generation entry_count');
    const unsigned = { ...value };
    delete unsigned.generation_hash;
    if (value.generation_hash !== sha256Text(stableStringify(unsigned))) fail('TAMPERED_LEDGER_GENERATION', 'ledger generation hash is invalid');
    return Object.freeze({
        ...value,
        operation_identity: Object.freeze({ ...value.operation_identity }),
        ledger_identity: Object.freeze({ ...value.ledger_identity }),
    });
}

function buildRunLockGeneration({ operationRoot, operationIdentity, ledgerRoot, ledgerIdentity, ledger } = {}) {
    const root = path.resolve(operationRoot);
    const resolvedLedgerRoot = path.resolve(ledgerRoot);
    assertPlainObject(operationIdentity, 'ledger generation operation identity');
    assertPlainObject(ledgerIdentity, 'ledger generation ledger identity');
    assertPlainObject(ledger, 'ledger generation ledger');
    const entryCount = ledger.entries.length;
    const lastEntryHash = entryCount === 0 ? ledger.epoch.genesis_entry_hash : ledger.last_entry_hash;
    const unsigned = {
        schema_version: RUN_LOCK_GENERATION_SCHEMA_VERSION,
        operation_root: root,
        operation_identity: { ...operationIdentity },
        ledger_root: resolvedLedgerRoot,
        ledger_identity: { ...ledgerIdentity },
        epoch_id: ledger.epoch.epoch_id,
        epoch_genesis_hash: ledger.epoch.genesis_entry_hash,
        entry_count: entryCount,
        last_entry_hash: lastEntryHash,
    };
    return validateRunLockGeneration({ ...unsigned, generation_hash: sha256Text(stableStringify(unsigned)) });
}

function readRunLockGenerations(token) {
    const prefix = `${RUN_LOCK_GENERATION_FILE_PREFIX}${sha256Text(token.root)}-`;
    const names = fs.readdirSync(directoryFdPath(token.trust_directory_fd)).filter(name => name.startsWith(prefix));
    const generations = [];
    for (const name of names) {
        if (!/^\d{12}\.json$/.test(name.slice(prefix.length))) {
            fail('INVALID_LEDGER_GENERATION', 'ledger generation anchor filename is invalid');
        }
        const generation = validateRunLockGeneration(readCanonicalJson(scopedPath(token.trust_directory_fd, name), 'Stage D ledger generation anchor'));
        if (name !== runLockGenerationFile(token.root, generation.entry_count)) fail('INVALID_LEDGER_GENERATION', 'ledger generation anchor filename does not bind entry_count');
        generations.push(generation);
    }
    return generations.sort((left, right) => left.entry_count - right.entry_count);
}

function assertRunLockGenerationMatchesLedger(generation, ledger, { operationRoot, operationIdentity, ledgerRoot, ledgerIdentity } = {}) {
    if (generation.operation_root !== path.resolve(operationRoot) || !sameDirectoryIdentity(generation.operation_identity, operationIdentity)) fail('LEDGER_GENERATION_CHANGED', 'Stage D operation root identity changed since the last cycle');
    if (generation.ledger_root !== path.resolve(ledgerRoot) || !sameDirectoryIdentity(generation.ledger_identity, ledgerIdentity)) fail('LEDGER_GENERATION_CHANGED', 'request ledger root identity changed since the last Stage D cycle');
    if (generation.epoch_id !== ledger.epoch.epoch_id || generation.epoch_genesis_hash !== ledger.epoch.genesis_entry_hash) {
        fail('LEDGER_GENERATION_CHANGED', 'request accounting epoch changed since the last Stage D cycle');
    }
    if (generation.entry_count > ledger.entries.length) fail('LEDGER_GENERATION_ROLLBACK', 'request ledger lost entries since the last Stage D cycle');
    const observed = generation.entry_count === 0
        ? ledger.epoch.genesis_entry_hash
        : ledger.entries[generation.entry_count - 1]?.entry_hash;
    if (observed !== generation.last_entry_hash) fail('LEDGER_GENERATION_ROLLBACK', 'request ledger history no longer contains the anchored last entry');
}

function latestBoundRunLockGeneration(token, ledger, ledgerRoot) {
    const latest = readRunLockGenerations(token).at(-1);
    if (latest) {
        assertRunLockGenerationMatchesLedger(latest, ledger, {
            operationRoot: token.root,
            operationIdentity: token.root_identity,
            ledgerRoot,
            ledgerIdentity: ledger.root_identity,
        });
    }
    return latest;
}

function assertContinuationTerminalGeneration(context, ledger) {
    const latest = latestBoundRunLockGeneration(context, ledger, ledger.root);
    if (latest?.entry_count !== ledger.entries.length || latest.last_entry_hash !== ledger.last_entry_hash) {
        fail('STAGE_D_CONTINUATION_GENERATION_UNSEALED', 'the first terminal ledger generation lacks its exact durable anchor');
    }
}

function bindStageDRunLockGeneration(token, { ledgerRoot = token?.root, expectedLedgerIdentity = null } = {}) {
    if (!activeLockTokens.has(token)) fail('INVALID_LOCK_TOKEN', 'an active Stage D run lock token is required');
    if (typeof ledgerRoot !== 'string' || !ledgerRoot.trim()) fail('LEDGER_GENERATION_CHANGED', 'request ledger root is required');
    const resolvedLedgerRoot = path.resolve(ledgerRoot);
    const ledger = readRequestLedger({ ledgerRoot: resolvedLedgerRoot, expectedRootIdentity: expectedLedgerIdentity });
    const latest = latestBoundRunLockGeneration(token, ledger, resolvedLedgerRoot);
    const current = buildRunLockGeneration({
        operationRoot: token.root,
        operationIdentity: token.root_identity,
        ledgerRoot: resolvedLedgerRoot,
        ledgerIdentity: ledger.root_identity,
        ledger,
    });
    if (!latest || current.entry_count > latest.entry_count) {
        writeExclusiveImmutable(
            scopedPath(token.trust_directory_fd, runLockGenerationFile(token.root, current.entry_count)),
            current,
            'Stage D ledger generation anchor',
            { directoryFd: token.trust_directory_fd, mode: 0o400 },
        );
    } else if (current.last_entry_hash !== latest.last_entry_hash) {
        fail('LEDGER_GENERATION_CHANGED', 'request ledger generation hash changed without an append-only extension');
    }
    return current;
}

function appendRequestEvent({ ledgerRoot, expectedRootIdentity = null, eventType, request, recordedAt, eventId } = {}) {
    const ledger = readRequestLedger({ ledgerRoot, expectedRootIdentity });
    const rootDescriptor = openTrustedDirectoryDescriptor(ledger.root, 'request ledger root', expectedRootIdentity || ledger.root_identity);
    let entriesDescriptor;
    try {
        entriesDescriptor = openChildDirectoryDescriptor(rootDescriptor.fd, ENTRY_DIRECTORY, 'request ledger entries directory', ledger.entries_identity);
        const sequence = ledger.entries.length + 1;
        const entry = {
            schema_version: LEDGER_SCHEMA_VERSION,
            sequence,
            event_id: eventId || `rle_${crypto.randomUUID()}`,
            recorded_at: recordedAt,
            previous_entry_hash: ledger.last_entry_hash,
            event_type: eventType,
            request,
        };
        validateEntry({ ...entry, entry_hash: sha256Text(stableStringify(entry)) }, {
            expectedSequence: sequence,
            previousHash: ledger.last_entry_hash,
            requests: new Map(ledger.requests.map(row => [row.request_id, row])),
        });
        const name = `${String(sequence).padStart(12, '0')}.json`;
        writeExclusiveImmutable(scopedPath(entriesDescriptor.fd, name), { ...entry, entry_hash: sha256Text(stableStringify(entry)) }, 'request ledger entry', { directoryFd: entriesDescriptor.fd });
    } catch (error) {
        if (error?.code === 'EEXIST') fail('LEDGER_CONCURRENCY_AMBIGUOUS', 'request ledger changed concurrently; reconciliation is required');
        throw error;
    } finally {
        closeDirectoryDescriptor(entriesDescriptor);
        closeDirectoryDescriptor(rootDescriptor);
    }
    return readRequestLedger({ ledgerRoot, expectedRootIdentity: expectedRootIdentity || ledger.root_identity });
}

function latestRequest(ledger, requestId) {
    const request = ledger.requests.find(row => row.request_id === requestId);
    if (!request) fail('UNKNOWN_REQUEST_ID', 'request_id is absent from ledger');
    return request;
}

function recordRequestIntent({ ledgerRoot, expectedRootIdentity = null, requestId, runId, createdAt, recordedAt = createdAt }) {
    return appendRequestEvent({ ledgerRoot, expectedRootIdentity, eventType: 'REQUEST_INTENT', request: intentRecord({ requestId, runId, createdAt }), recordedAt });
}

function markTransmissionStarted({ ledgerRoot, expectedRootIdentity = null, requestId, transmittedAt, recordedAt = transmittedAt }) {
    const ledger = readRequestLedger({ ledgerRoot, expectedRootIdentity });
    const previous = latestRequest(ledger, requestId);
    return appendRequestEvent({
        ledgerRoot,
        expectedRootIdentity,
        eventType: 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED',
        recordedAt,
        request: { ...previous, transmission_state: 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED', transmitted_at: transmittedAt, quota_units_charged_or_assumed: 1 },
    });
}

function markRequestTerminal({ ledgerRoot, expectedRootIdentity = null, requestId, terminalState, at, receiptEvidenceReference = null, errorClassification = null, providerQuota = null, recordedAt = at }) {
    if (!TERMINAL_STATES.has(terminalState)) fail('INVALID_REQUEST', 'terminalState is invalid');
    const ledger = readRequestLedger({ ledgerRoot, expectedRootIdentity });
    const previous = latestRequest(ledger, requestId);
    const request = {
        ...previous,
        terminal_state: terminalState,
        ...(['RESPONSE_RECEIVED', 'HTTP_FAILURE_AFTER_TRANSMISSION', 'POST_RESPONSE_PROCESSING_FAILURE'].includes(terminalState) ? { response_received_at: at } : {}),
        receipt_evidence_reference: receiptEvidenceReference,
        error_classification: errorClassification,
        provider_quota: providerQuota,
    };
    return appendRequestEvent({ ledgerRoot, expectedRootIdentity, eventType: terminalState, request, recordedAt });
}

function requestIsConsumed(request) {
    return request.transmission_state === 'TRANSMISSION_STARTED_OR_MAY_HAVE_STARTED';
}

function ledgerUsageSummary(ledger) {
    const consumed = ledger.requests.filter(requestIsConsumed);
    return Object.freeze({
        request_count: ledger.requests.length,
        consumed_request_count: consumed.length,
        cancelled_before_transmission_count: ledger.requests.filter(row => row.terminal_state === 'CANCELLED_BEFORE_TRANSMISSION').length,
        ambiguous_consumed_request_ids: consumed.filter(row => row.terminal_state === null).map(row => row.request_id).sort(),
    });
}

function validateRunLockFence(lock, label) {
    assertExactKeys(lock, ['schema_version', 'run_id', 'acquired_at', 'lock_hash'], label);
    if (lock.schema_version !== RUN_LOCK_SCHEMA_VERSION) fail('INVALID_LOCK', `${label} schema is invalid`);
    assertToken(lock.run_id, 'run_id');
    assertUtc(lock.acquired_at, `${label} acquired_at`);
    const unsigned = { ...lock };
    delete unsigned.lock_hash;
    if (lock.lock_hash !== sha256Text(stableStringify(unsigned))) fail('TAMPERED_LOCK', `${label} hash is invalid`);
    return Object.freeze(lock);
}

// eslint-disable-next-line complexity -- reconciliation checks the external trust fence, ancestor, parent and root independently.
function inspectStageDRunLock({ operationRoot, runLockTrustRoot } = {}) {
    const resolvedRoot = path.resolve(operationRoot);
    const trustRootPath = resolveRunLockTrustRoot(resolvedRoot, runLockTrustRoot);
    let trustDescriptor;
    let rootBundle;
    const lockPath = path.join(resolvedRoot, RUN_LOCK_FILE);
    const parentLockPath = path.join(path.dirname(resolvedRoot), runLockParentFile(resolvedRoot));
    const ancestorLockPath = path.join(path.dirname(path.dirname(resolvedRoot)), runLockAncestorFile(resolvedRoot));
    const trustLockPath = path.join(trustRootPath, runLockTrustFile(resolvedRoot));
    try {
        trustDescriptor = openTrustedRuntimeRoot(resolvedRoot, trustRootPath);
        rootBundle = openTrustedRootWithParent(resolvedRoot, 'Stage D operation root');
        const { ancestorDescriptor, parentDescriptor, rootDescriptor } = rootBundle;
        const root = rootDescriptor.path;
        const scopedTrustLockPath = scopedPath(trustDescriptor.fd, runLockTrustFile(resolvedRoot));
        // The external fence is checked first.  A replacement operation-root
        // parent cannot hide a run whose outcome is still unresolved.
        if (fs.existsSync(scopedTrustLockPath)) {
            try {
                const trustLock = validateRunLockFence(readCanonicalJson(scopedTrustLockPath, 'Stage D runtime trust lock'), 'Stage D runtime trust lock');
                return Object.freeze({ state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION', lock_path: path.join(root, RUN_LOCK_FILE), parent_lock_path: path.join(parentDescriptor.path, runLockParentFile(resolvedRoot)), ancestor_lock_path: ancestorDescriptor ? path.join(ancestorDescriptor.path, runLockAncestorFile(resolvedRoot)) : null, trust_lock_path: trustLockPath, lock: trustLock });
            } catch (error) {
                return Object.freeze({ state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', lock_path: path.join(root, RUN_LOCK_FILE), parent_lock_path: path.join(parentDescriptor.path, runLockParentFile(resolvedRoot)), ancestor_lock_path: ancestorDescriptor ? path.join(ancestorDescriptor.path, runLockAncestorFile(resolvedRoot)) : null, trust_lock_path: trustLockPath, error_code: error.code || 'INVALID_LOCK' });
            }
        }
        if (ancestorDescriptor) {
            const scopedAncestorLockPath = scopedPath(ancestorDescriptor.fd, runLockAncestorFile(resolvedRoot));
            if (fs.existsSync(scopedAncestorLockPath)) {
                try {
                    const ancestorLock = validateRunLockFence(readCanonicalJson(scopedAncestorLockPath, 'Stage D ancestor run lock'), 'Stage D ancestor run lock');
                    return Object.freeze({ state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION', lock_path: path.join(root, RUN_LOCK_FILE), parent_lock_path: path.join(parentDescriptor.path, runLockParentFile(resolvedRoot)), ancestor_lock_path: ancestorDescriptor ? path.join(ancestorDescriptor.path, runLockAncestorFile(resolvedRoot)) : null, trust_lock_path: trustLockPath, lock: ancestorLock });
                } catch (error) {
                    return Object.freeze({ state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', lock_path: lockPath, parent_lock_path: parentLockPath, ancestor_lock_path: ancestorLockPath, trust_lock_path: trustLockPath, error_code: error.code || 'INVALID_LOCK' });
                }
            }
        }
        const scopedParentLockPath = scopedPath(parentDescriptor.fd, runLockParentFile(resolvedRoot));
        if (fs.existsSync(scopedParentLockPath)) {
            try {
                const parentLock = validateRunLockFence(readCanonicalJson(scopedParentLockPath, 'Stage D parent run lock'), 'Stage D parent run lock');
                return Object.freeze({ state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION', lock_path: path.join(root, RUN_LOCK_FILE), parent_lock_path: path.join(parentDescriptor.path, runLockParentFile(resolvedRoot)), ancestor_lock_path: ancestorDescriptor ? path.join(ancestorDescriptor.path, runLockAncestorFile(resolvedRoot)) : null, trust_lock_path: trustLockPath, lock: parentLock });
            } catch (error) {
                return Object.freeze({ state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', lock_path: lockPath, parent_lock_path: parentLockPath, ancestor_lock_path: ancestorLockPath, trust_lock_path: trustLockPath, error_code: error.code || 'INVALID_LOCK' });
            }
        }
        const scopedLockPath = scopedPath(rootDescriptor.fd, RUN_LOCK_FILE);
        if (!fs.existsSync(scopedLockPath)) return Object.freeze({ state: 'ABSENT', lock_path: path.join(root, RUN_LOCK_FILE), parent_lock_path: path.join(parentDescriptor.path, runLockParentFile(resolvedRoot)), ancestor_lock_path: ancestorDescriptor ? path.join(ancestorDescriptor.path, runLockAncestorFile(resolvedRoot)) : null, trust_lock_path: trustLockPath });
        const lock = validateRunLockFence(readCanonicalJson(scopedLockPath, 'Stage D run lock'), 'Stage D run lock');
        return Object.freeze({ state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION', lock_path: path.join(root, RUN_LOCK_FILE), parent_lock_path: path.join(parentDescriptor.path, runLockParentFile(resolvedRoot)), ancestor_lock_path: ancestorDescriptor ? path.join(ancestorDescriptor.path, runLockAncestorFile(resolvedRoot)) : null, trust_lock_path: trustLockPath, lock });
    } catch (error) {
        return Object.freeze({ state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', lock_path: lockPath, parent_lock_path: parentLockPath, ancestor_lock_path: ancestorLockPath, trust_lock_path: trustLockPath, error_code: error.code || 'INVALID_LOCK' });
    } finally {
        closeDirectoryDescriptor(rootBundle?.rootDescriptor);
        closeDirectoryDescriptor(rootBundle?.parentDescriptor);
        closeDirectoryDescriptor(rootBundle?.ancestorDescriptor);
        closeDirectoryDescriptor(trustDescriptor);
    }
}

// eslint-disable-next-line complexity -- lock acquisition enumerates trust/ancestor/parent/root reconciliation states.
function acquireStageDRunLock({ operationRoot, runId, acquiredAt, runLockTrustRoot, expectedOperationIdentity = null, expectedTrustIdentity = null } = {}) {
    const root = path.resolve(operationRoot);
    assertToken(runId, 'run_id');
    assertUtc(acquiredAt, 'lock acquiredAt');
    const lockPath = path.join(root, RUN_LOCK_FILE);
    const parentLockPath = path.join(path.dirname(root), runLockParentFile(root));
    const ancestorLockPath = path.join(path.dirname(path.dirname(root)), runLockAncestorFile(root));
    const trustRootPath = resolveRunLockTrustRoot(root, runLockTrustRoot);
    const trustLockPath = path.join(trustRootPath, runLockTrustFile(root));
    const unsigned = { schema_version: RUN_LOCK_SCHEMA_VERSION, run_id: runId, acquired_at: acquiredAt };
    const lock = { ...unsigned, lock_hash: sha256Text(stableStringify(unsigned)) };
    const trustDescriptor = openTrustedRuntimeRoot(root, trustRootPath, expectedTrustIdentity);
    let rootBundle;
    try {
        rootBundle = openTrustedRootWithParent(root, 'Stage D operation root', expectedOperationIdentity);
    } catch (error) {
        closeDirectoryDescriptor(trustDescriptor);
        throw error;
    }
    const { ancestorDescriptor, parentDescriptor, rootDescriptor: directoryDescriptor } = rootBundle;
    if (!ancestorDescriptor) {
        closeDirectoryDescriptor(parentDescriptor);
        closeDirectoryDescriptor(directoryDescriptor);
        closeDirectoryDescriptor(trustDescriptor);
        fail('UNSAFE_PATH', 'Stage D operation root requires a non-root ancestor for reconciliation fencing');
    }
    let trustLockCreated = false;
    let ancestorLockCreated = false;
    let parentLockCreated = false;
    let lockCreated = false;
    try {
        try {
            writeExclusiveImmutable(scopedPath(trustDescriptor.fd, runLockTrustFile(root)), lock, 'Stage D runtime trust lock', { directoryFd: trustDescriptor.fd });
            trustLockCreated = true;
        } catch (error) {
            if (error?.code === 'EEXIST') {
                let current;
                try {
                    current = { state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION', lock: validateRunLockFence(readCanonicalJson(scopedPath(trustDescriptor.fd, runLockTrustFile(root)), 'Stage D runtime trust lock'), 'Stage D runtime trust lock') };
                } catch (readError) {
                    current = { state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', error_code: readError.code || 'INVALID_LOCK' };
                }
                if (current.state === 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION') fail('STAGE_D_RUN_ACTIVE_OR_STALE', 'a prior Stage D runtime trust fence exists; reconciliation is required before another provider request');
                fail('AMBIGUOUS_RUN_LOCK', 'Stage D runtime trust fence is ambiguous; reconciliation is required before another provider request');
            }
            throw error;
        }
        try {
            writeExclusiveImmutable(scopedPath(ancestorDescriptor.fd, runLockAncestorFile(root)), lock, 'Stage D ancestor run lock', { directoryFd: ancestorDescriptor.fd });
            ancestorLockCreated = true;
        } catch (error) {
            if (error?.code === 'EEXIST') {
                let current;
                try {
                    const existing = readCanonicalJson(scopedPath(ancestorDescriptor.fd, runLockAncestorFile(root)), 'Stage D ancestor run lock');
                    assertExactKeys(existing, ['schema_version', 'run_id', 'acquired_at', 'lock_hash'], 'Stage D ancestor run lock');
                    const unsignedExisting = { ...existing };
                    delete unsignedExisting.lock_hash;
                    if (existing.lock_hash !== sha256Text(stableStringify(unsignedExisting))) fail('TAMPERED_LOCK', 'Stage D ancestor run lock hash is invalid');
                    current = { state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION' };
                } catch (readError) {
                    current = { state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', error_code: readError.code || 'INVALID_LOCK' };
                }
                fs.unlinkSync(scopedPath(trustDescriptor.fd, runLockTrustFile(root)));
                fsyncDirectoryFd(trustDescriptor.fd);
                trustLockCreated = false;
                if (current.state === 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION') fail('STAGE_D_RUN_ACTIVE_OR_STALE', 'a prior Stage D run lock exists; reconciliation is required before another provider request');
                fail('AMBIGUOUS_RUN_LOCK', 'Stage D ancestor run lock is ambiguous; reconciliation is required before another provider request');
            }
            throw error;
        }
        try {
            writeExclusiveImmutable(scopedPath(parentDescriptor.fd, runLockParentFile(root)), lock, 'Stage D parent run lock', { directoryFd: parentDescriptor.fd });
            parentLockCreated = true;
        } catch (error) {
            if (error?.code === 'EEXIST') {
                let current;
                try {
                    const existing = readCanonicalJson(scopedPath(parentDescriptor.fd, runLockParentFile(root)), 'Stage D parent run lock');
                    assertExactKeys(existing, ['schema_version', 'run_id', 'acquired_at', 'lock_hash'], 'Stage D parent run lock');
                    const unsignedExisting = { ...existing };
                    delete unsignedExisting.lock_hash;
                    if (existing.lock_hash !== sha256Text(stableStringify(unsignedExisting))) fail('TAMPERED_LOCK', 'Stage D parent run lock hash is invalid');
                    current = { state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION' };
                } catch (readError) {
                    current = { state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', error_code: readError.code || 'INVALID_LOCK' };
                }
                fs.unlinkSync(scopedPath(ancestorDescriptor.fd, runLockAncestorFile(root)));
                fsyncDirectoryFd(ancestorDescriptor.fd);
                ancestorLockCreated = false;
                fs.unlinkSync(scopedPath(trustDescriptor.fd, runLockTrustFile(root)));
                fsyncDirectoryFd(trustDescriptor.fd);
                trustLockCreated = false;
                if (current.state === 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION') fail('STAGE_D_RUN_ACTIVE_OR_STALE', 'a prior Stage D run lock exists; reconciliation is required before another provider request');
                fail('AMBIGUOUS_RUN_LOCK', 'Stage D parent run lock is ambiguous; reconciliation is required before another provider request');
            }
            throw error;
        }
        try {
            writeExclusiveImmutable(scopedPath(directoryDescriptor.fd, RUN_LOCK_FILE), lock, 'Stage D run lock', { directoryFd: directoryDescriptor.fd });
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
            // We own the parent sentinel, so remove it before reporting the
            // existing child lock.  A failed cleanup remains fail-closed.
            fs.unlinkSync(scopedPath(parentDescriptor.fd, runLockParentFile(root)));
            fsyncDirectoryFd(parentDescriptor.fd);
            parentLockCreated = false;
            fs.unlinkSync(scopedPath(ancestorDescriptor.fd, runLockAncestorFile(root)));
            fsyncDirectoryFd(ancestorDescriptor.fd);
            ancestorLockCreated = false;
            fs.unlinkSync(scopedPath(trustDescriptor.fd, runLockTrustFile(root)));
            fsyncDirectoryFd(trustDescriptor.fd);
            trustLockCreated = false;
            let current;
            try {
                const existing = readCanonicalJson(scopedPath(directoryDescriptor.fd, RUN_LOCK_FILE), 'Stage D run lock');
                assertExactKeys(existing, ['schema_version', 'run_id', 'acquired_at', 'lock_hash'], 'Stage D run lock');
                const unsignedExisting = { ...existing };
                delete unsignedExisting.lock_hash;
                if (existing.lock_hash !== sha256Text(stableStringify(unsignedExisting))) fail('TAMPERED_LOCK', 'Stage D run lock hash is invalid');
                current = { state: 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION' };
            } catch (readError) {
                current = { state: 'AMBIGUOUS_REQUIRES_RECONCILIATION', error_code: readError.code || 'INVALID_LOCK' };
            }
            if (current.state === 'ACTIVE_OR_STALE_REQUIRES_RECONCILIATION') fail('STAGE_D_RUN_ACTIVE_OR_STALE', 'a prior Stage D run lock exists; reconciliation is required before another provider request');
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D run lock is ambiguous; reconciliation is required before another provider request');
        }
        lockCreated = true;
    } finally {
        if (!lockCreated) {
            if (parentLockCreated) {
                try {
                    fs.unlinkSync(scopedPath(parentDescriptor.fd, runLockParentFile(root)));
                    fsyncDirectoryFd(parentDescriptor.fd);
                } catch {
                    // Preserve the sentinel when cleanup is ambiguous.
                }
            }
            if (ancestorLockCreated) {
                try {
                    fs.unlinkSync(scopedPath(ancestorDescriptor.fd, runLockAncestorFile(root)));
                    fsyncDirectoryFd(ancestorDescriptor.fd);
                } catch {
                    // Preserve the ancestor sentinel when cleanup is ambiguous.
                }
            }
            if (trustLockCreated) {
                try {
                    fs.unlinkSync(scopedPath(trustDescriptor.fd, runLockTrustFile(root)));
                    fsyncDirectoryFd(trustDescriptor.fd);
                } catch {
                    // Preserve the external trust fence when cleanup is ambiguous.
                }
            }
            closeDirectoryDescriptor(directoryDescriptor);
            closeDirectoryDescriptor(parentDescriptor);
            closeDirectoryDescriptor(ancestorDescriptor);
            closeDirectoryDescriptor(trustDescriptor);
        }
    }
    let stat;
    let parentStat;
    let ancestorStat;
    let trustStat;
    try {
        stat = fs.lstatSync(scopedPath(directoryDescriptor.fd, RUN_LOCK_FILE));
        if (stat.isSymbolicLink() || !stat.isFile()) fail('UNSAFE_PATH', 'new Stage D run lock is unsafe');
        parentStat = fs.lstatSync(scopedPath(parentDescriptor.fd, runLockParentFile(root)));
        if (parentStat.isSymbolicLink() || !parentStat.isFile()) fail('UNSAFE_PATH', 'new Stage D parent run lock is unsafe');
        ancestorStat = fs.lstatSync(scopedPath(ancestorDescriptor.fd, runLockAncestorFile(root)));
        if (ancestorStat.isSymbolicLink() || !ancestorStat.isFile()) fail('UNSAFE_PATH', 'new Stage D ancestor run lock is unsafe');
        trustStat = fs.lstatSync(scopedPath(trustDescriptor.fd, runLockTrustFile(root)));
        if (trustStat.isSymbolicLink() || !trustStat.isFile()) fail('UNSAFE_PATH', 'new Stage D runtime trust lock is unsafe');
    } catch (error) {
        // The lock is intentionally left in place for reconciliation, but no
        // descriptor may leak when post-create validation cannot complete.
        closeDirectoryDescriptor(directoryDescriptor);
        closeDirectoryDescriptor(parentDescriptor);
        closeDirectoryDescriptor(ancestorDescriptor);
        closeDirectoryDescriptor(trustDescriptor);
        throw error;
    }
    const token = Object.freeze({
        root,
        lock_path: lockPath,
        parent_lock_path: parentLockPath,
        ancestor_lock_path: ancestorLockPath,
        trust_root: trustRootPath,
        trust_lock_path: trustLockPath,
        lock_hash: lock.lock_hash,
        run_id: runId,
        dev: stat.dev,
        ino: stat.ino,
        parent_dev: parentStat.dev,
        parent_ino: parentStat.ino,
        ancestor_dev: ancestorStat.dev,
        ancestor_ino: ancestorStat.ino,
        trust_dev: trustStat.dev,
        trust_ino: trustStat.ino,
        directory_fd: directoryDescriptor.fd,
        parent_directory_fd: parentDescriptor.fd,
        ancestor_directory_fd: ancestorDescriptor.fd,
        trust_directory_fd: trustDescriptor.fd,
        root_identity: directoryDescriptor.identity,
        parent_identity: parentDescriptor.identity,
        ancestor_identity: ancestorDescriptor.identity,
        trust_identity: trustDescriptor.identity,
    });
    activeLockTokens.add(token);
    return token;
}

// eslint-disable-next-line complexity -- release validates the external trust fence plus three immutable lock records.
function releaseStageDRunLock(token) {
    if (!activeLockTokens.has(token)) fail('INVALID_LOCK_TOKEN', 'an active Stage D run lock token is required');
    let released = false;
    let currentTrust;
    try {
        const trustStat = fs.fstatSync(token.trust_directory_fd);
        if (!trustStat.isDirectory() || !sameDirectoryIdentity(trustStat, token.trust_identity)) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D runtime trust-root identity changed; manual reconciliation is required');
        }
        const rootStat = fs.fstatSync(token.directory_fd);
        if (!rootStat.isDirectory() || !sameDirectoryIdentity(rootStat, token.root_identity)) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D run-lock directory identity changed; manual reconciliation is required');
        }
        const parentStat = fs.fstatSync(token.parent_directory_fd);
        if (!parentStat.isDirectory() || !sameDirectoryIdentity(parentStat, token.parent_identity)) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D run-lock parent identity changed; manual reconciliation is required');
        }
        // A pinned descriptor alone is not enough for release: verify that the
        // public path still names the exact generation that acquired the lock.
        // Otherwise a post-transmission root swap could make us delete the
        // fence and let the replacement ledger re-enter.
        const currentAncestor = openDirectoryDescriptor(path.dirname(path.dirname(token.root)), 'Stage D operation ancestor', token.ancestor_identity);
        const currentParent = openChildDirectoryDescriptor(currentAncestor.fd, path.basename(path.dirname(token.root)), 'Stage D operation parent', token.parent_identity);
        try {
            const currentRoot = directoryIdentity(scopedPath(currentParent.fd, path.basename(token.root)), 'Stage D operation root');
            if (!sameDirectoryIdentity(currentRoot, token.root_identity)) fail('AMBIGUOUS_RUN_LOCK', 'Stage D operation root path generation changed; manual reconciliation is required');
        } finally {
            closeDirectoryDescriptor(currentParent);
            closeDirectoryDescriptor(currentAncestor);
        }
        currentTrust = openTrustedRuntimeRoot(token.root, token.trust_root, token.trust_identity);
        const lockPath = scopedPath(token.directory_fd, RUN_LOCK_FILE);
        const parentLockPath = scopedPath(token.parent_directory_fd, runLockParentFile(token.root));
        const ancestorLockPath = scopedPath(token.ancestor_directory_fd, runLockAncestorFile(token.root));
        const trustLockPath = scopedPath(token.trust_directory_fd, runLockTrustFile(token.root));
        const observed = readRegularFileBytes(lockPath, 'Stage D run lock');
        if (observed.stat.dev !== token.dev || observed.stat.ino !== token.ino) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D run lock inode changed; manual reconciliation is required');
        }
        const lock = parseCanonicalJsonBytes(observed.bytes, 'Stage D run lock');
        if (lock.lock_hash !== token.lock_hash || lock.run_id !== token.run_id) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D run lock ownership changed; manual reconciliation is required');
        }
        const observedParent = readRegularFileBytes(parentLockPath, 'Stage D parent run lock');
        if (observedParent.stat.dev !== token.parent_dev || observedParent.stat.ino !== token.parent_ino) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D parent run lock inode changed; manual reconciliation is required');
        }
        const parentLock = parseCanonicalJsonBytes(observedParent.bytes, 'Stage D parent run lock');
        if (parentLock.lock_hash !== token.lock_hash || parentLock.run_id !== token.run_id) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D parent run lock ownership changed; manual reconciliation is required');
        }
        const observedAncestor = readRegularFileBytes(ancestorLockPath, 'Stage D ancestor run lock');
        if (observedAncestor.stat.dev !== token.ancestor_dev || observedAncestor.stat.ino !== token.ancestor_ino) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D ancestor run lock inode changed; manual reconciliation is required');
        }
        const ancestorLock = parseCanonicalJsonBytes(observedAncestor.bytes, 'Stage D ancestor run lock');
        if (ancestorLock.lock_hash !== token.lock_hash || ancestorLock.run_id !== token.run_id) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D ancestor run lock ownership changed; manual reconciliation is required');
        }
        const observedTrust = readRegularFileBytes(trustLockPath, 'Stage D runtime trust lock');
        if (observedTrust.stat.dev !== token.trust_dev || observedTrust.stat.ino !== token.trust_ino) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D runtime trust lock inode changed; manual reconciliation is required');
        }
        const trustLock = parseCanonicalJsonBytes(observedTrust.bytes, 'Stage D runtime trust lock');
        if (trustLock.lock_hash !== token.lock_hash || trustLock.run_id !== token.run_id) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D runtime trust lock ownership changed; manual reconciliation is required');
        }
        // Re-open and revalidate immediately before the unlink.  The directory
        // descriptor keeps the operation scoped to the trusted root, while the
        // second identity check prevents a replacement lock from being removed
        // after the first check.  A mismatch leaves the lock for reconciliation.
        const finalObserved = readRegularFileBytes(lockPath, 'Stage D run lock');
        if (finalObserved.stat.dev !== token.dev || finalObserved.stat.ino !== token.ino || finalObserved.bytes !== observed.bytes) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D run lock changed during release; manual reconciliation is required');
        }
        const finalParentObserved = readRegularFileBytes(parentLockPath, 'Stage D parent run lock');
        if (finalParentObserved.stat.dev !== token.parent_dev || finalParentObserved.stat.ino !== token.parent_ino || finalParentObserved.bytes !== observedParent.bytes) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D parent run lock changed during release; manual reconciliation is required');
        }
        const finalAncestorObserved = readRegularFileBytes(ancestorLockPath, 'Stage D ancestor run lock');
        if (finalAncestorObserved.stat.dev !== token.ancestor_dev || finalAncestorObserved.stat.ino !== token.ancestor_ino || finalAncestorObserved.bytes !== observedAncestor.bytes) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D ancestor run lock changed during release; manual reconciliation is required');
        }
        const finalTrustObserved = readRegularFileBytes(trustLockPath, 'Stage D runtime trust lock');
        if (finalTrustObserved.stat.dev !== token.trust_dev || finalTrustObserved.stat.ino !== token.trust_ino || finalTrustObserved.bytes !== observedTrust.bytes) {
            fail('AMBIGUOUS_RUN_LOCK', 'Stage D runtime trust lock changed during release; manual reconciliation is required');
        }
        fs.unlinkSync(lockPath);
        fsyncDirectoryFd(token.directory_fd);
        fs.unlinkSync(parentLockPath);
        fsyncDirectoryFd(token.parent_directory_fd);
        fs.unlinkSync(ancestorLockPath);
        fsyncDirectoryFd(token.ancestor_directory_fd);
        // The external fence is removed last.  If any earlier unlink fails,
        // it still prevents a replacement operation root from re-entering.
        fs.unlinkSync(trustLockPath);
        fsyncDirectoryFd(token.trust_directory_fd);
        // Do not inspect these paths after unlink. A next owner may create a
        // fresh generation immediately after the fence is removed; that is
        // not evidence that this release failed. The pinned directory
        // identities, pre-unlink record identities/content, successful
        // unlink and directory fsync define the release boundary. Any
        // unlink/fsync error remains ambiguous and leaves reconciliation
        // required.
        released = true;
        activeLockTokens.delete(token);
    } finally {
        if (!released) activeLockTokens.delete(token);
        fs.closeSync(token.directory_fd);
        fs.closeSync(token.parent_directory_fd);
        fs.closeSync(token.ancestor_directory_fd);
        fs.closeSync(token.trust_directory_fd);
        closeDirectoryDescriptor(currentTrust);
    }
}

// eslint-disable-next-line complexity -- quota config is deliberately fail-closed field by field.
function validateQuotaConfiguration(value, { now } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail('UNVERIFIED_QUOTA_CONFIGURATION', 'verified quota configuration is required before provider transmission');
    }
    assertExactKeys(
        value,
        [
            'schema_version',
            'provider',
            'subscription_tier',
            'quota_evidence_class',
            'quota_evidence_verified',
            'quota_evidence_source',
            'billing_period_id',
            'period_start_at',
            'period_end_at',
            'monthly_quota_limit',
            'reserved_safety_buffer',
            'automated_spend_limit',
            'max_requests_per_stage_d_run',
            'max_requests_per_day',
            'stop_before_quota_exhaustion_threshold',
            'configured_markets',
            'configured_regions',
            'market_count',
            'region_count',
            'expected_request_cost_credits',
            'max_provider_requests_per_cycle',
            'quota_reset_rule',
            'automatic_zero_on_calendar_change',
            'historical_pre_epoch_request_total',
            'historical_pre_epoch_exact_total',
            'post_epoch_usage_source',
        ],
        'Stage D quota configuration'
    );
    if (value.schema_version !== QUOTA_SCHEMA_VERSION || value.quota_evidence_verified !== true) {
        fail('UNVERIFIED_QUOTA_CONFIGURATION', 'verified quota configuration is required before provider transmission');
    }
    if (value.provider !== PROVIDER || value.subscription_tier !== SUBSCRIPTION_TIER) {
        fail('INVALID_QUOTA_CONFIGURATION', 'provider plan identity is invalid');
    }
    if (value.quota_evidence_class !== QUOTA_EVIDENCE_CLASS) fail('INVALID_QUOTA_CONFIGURATION', 'quota evidence class is invalid');
    if (typeof value.quota_evidence_source !== 'string' || !value.quota_evidence_source.trim()) fail('INVALID_QUOTA_CONFIGURATION', 'quota evidence source is required');
    if (!/^\d{4}-\d{2}$/.test(value.billing_period_id || '')) fail('INVALID_QUOTA_CONFIGURATION', 'billing period ID is invalid');
    assertUtc(value.period_start_at, 'period_start_at');
    assertUtc(value.period_end_at, 'period_end_at');
    if (Date.parse(value.period_start_at) >= Date.parse(value.period_end_at)) fail('INVALID_QUOTA_CONFIGURATION', 'quota period is invalid');
    for (const field of ['monthly_quota_limit', 'reserved_safety_buffer', 'automated_spend_limit', 'max_requests_per_stage_d_run', 'stop_before_quota_exhaustion_threshold', 'market_count', 'region_count', 'expected_request_cost_credits', 'max_provider_requests_per_cycle']) {
        assertNonNegativeInteger(value[field], field);
    }
    if (value.monthly_quota_limit < 1 || value.max_requests_per_stage_d_run < 1 || value.automated_spend_limit < 1) {
        fail('INVALID_QUOTA_CONFIGURATION', 'quota limit, automated spend limit and run cap must be positive');
    }
    if (value.max_requests_per_day !== null) {
        assertNonNegativeInteger(value.max_requests_per_day, 'max_requests_per_day');
        if (value.max_requests_per_day < 1) fail('INVALID_QUOTA_CONFIGURATION', 'daily request cap must be positive when configured');
    }
    if (value.automated_spend_limit > value.monthly_quota_limit - value.reserved_safety_buffer - value.stop_before_quota_exhaustion_threshold) {
        fail('INVALID_QUOTA_CONFIGURATION', 'automated spend limit would consume the configured safety reserve');
    }
    if (value.reserved_safety_buffer + value.stop_before_quota_exhaustion_threshold >= value.monthly_quota_limit) {
        fail('INVALID_QUOTA_CONFIGURATION', 'quota safety buffers exhaust the monthly quota');
    }
    if (!Array.isArray(value.configured_markets) || value.configured_markets.length !== STAGE_D_MARKET_COUNT || value.configured_markets.some((market, index) => market !== CONFIGURED_MARKETS[index])) {
        fail('INVALID_QUOTA_CONFIGURATION', 'configured markets do not bind to the Stage D request');
    }
    if (!Array.isArray(value.configured_regions) || value.configured_regions.length !== STAGE_D_REGION_COUNT || value.configured_regions.some((region, index) => region !== CONFIGURED_REGIONS[index])) {
        fail('INVALID_QUOTA_CONFIGURATION', 'configured regions do not bind to the Stage D request');
    }
    if (value.market_count !== STAGE_D_MARKET_COUNT || value.region_count !== STAGE_D_REGION_COUNT) {
        fail('INVALID_QUOTA_CONFIGURATION', 'configured market/region counts are invalid');
    }
    if (value.expected_request_cost_credits !== value.market_count * value.region_count) {
        fail('INVALID_QUOTA_CONFIGURATION', 'expected request cost does not equal market count times region count');
    }
    if (value.max_provider_requests_per_cycle !== MAX_PROVIDER_REQUESTS_PER_CYCLE || value.max_requests_per_stage_d_run !== MAX_PROVIDER_REQUESTS_PER_CYCLE) {
        fail('INVALID_QUOTA_CONFIGURATION', 'provider request cycle cap is invalid');
    }
    if (value.quota_reset_rule !== QUOTA_RESET_RULE || value.automatic_zero_on_calendar_change !== LOCAL_LEDGER_AUTOMATIC_ZERO_ON_CALENDAR_CHANGE) {
        fail('INVALID_QUOTA_CONFIGURATION', 'quota reset uncertainty policy is invalid');
    }
    if (value.historical_pre_epoch_request_total !== HISTORICAL_PRE_EPOCH_REQUEST_TOTAL || value.historical_pre_epoch_exact_total !== HISTORICAL_PRE_EPOCH_EXACT_TOTAL) {
        fail('INVALID_QUOTA_CONFIGURATION', 'historical pre-epoch uncertainty must be preserved');
    }
    if (value.post_epoch_usage_source !== 'read_from_durable_request_ledger') fail('INVALID_QUOTA_CONFIGURATION', 'post-epoch usage source is invalid');
    if (now && (Date.parse(now) < Date.parse(value.period_start_at) || Date.parse(now) >= Date.parse(value.period_end_at))) {
        fail('INVALID_QUOTA_CONFIGURATION', 'current time is outside the locally governed quota period');
    }
    return Object.freeze({
        ...value,
        configured_markets: Object.freeze([...value.configured_markets]),
        configured_regions: Object.freeze([...value.configured_regions]),
    });
}

function createStageDTestQuotaConfiguration(value, { now } = {}) {
    if (process.env.NODE_ENV !== 'test') fail('UNVERIFIED_QUOTA_CONFIGURATION', 'test quota configuration is unavailable outside NODE_ENV=test');
    const normalized = validateQuotaConfiguration(value, { now });
    approvedQuotaConfigs.add(normalized);
    return normalized;
}

function assertApprovedQuotaConfiguration(value, { now } = {}) {
    if (!approvedQuotaConfigs.has(value)) fail('UNVERIFIED_QUOTA_CONFIGURATION', 'verified quota configuration must come from the trusted Stage D bootstrap');
    return validateQuotaConfiguration(value, { now });
}

// eslint-disable-next-line complexity -- local budget admission enumerates every ambiguous ledger state.
function assertBudgetLedgerValid(ledger, config, quotaAdjudication = null, { now = new Date().toISOString(), quotaConfigSha256 = null, quotaAdjudicationSha256 = null, quotaAdjudicationPredecessor = null, quotaAdjudicationPredecessorSha256 = null, expectedSourceMainSha = null, expectedSourceMainTreeSha = null, testRuntimeAuthorization = null } = {}) {
    if (!ledger || !ledger.epoch || !Array.isArray(ledger.requests)) fail('REQUEST_ACCOUNTING_AMBIGUOUS', 'durable request ledger is unavailable');
    validateEpoch(ledger.epoch);
    const periodStart = Date.parse(config.period_start_at);
    const periodEnd = Date.parse(config.period_end_at);
    const epochStarted = Date.parse(ledger.epoch.started_at);
    if (epochStarted < periodStart || epochStarted >= periodEnd) fail('REQUEST_ACCOUNTING_AMBIGUOUS', 'request accounting epoch is outside the locally governed budget period');
    const summary = ledgerUsageSummary(ledger);
    if (summary.ambiguous_consumed_request_ids.length) fail('REQUEST_ACCOUNTING_AMBIGUOUS', 'ambiguous consumed request state requires reconciliation');
    const unresolvedQuotaDivergences = [];
    for (const request of ledger.requests) {
        if (Date.parse(request.created_at) < epochStarted) fail('REQUEST_ACCOUNTING_AMBIGUOUS', 'request predates the sealed accounting epoch');
        if (request.transmitted_at !== null) {
            const transmittedAt = Date.parse(request.transmitted_at);
            if (transmittedAt < epochStarted || transmittedAt < periodStart || transmittedAt >= periodEnd) {
                fail('REQUEST_ACCOUNTING_AMBIGUOUS', 'request transmission is outside the sealed local accounting period');
            }
        }
        if (request.terminal_state === 'RESPONSE_RECEIVED' && request.provider_quota === null) {
            fail('PROVIDER_QUOTA_RECONCILIATION_REQUIRED', 'a successful response has no reconciled provider quota evidence');
        }
        // A quota-reconciliation failure is a valid consumed terminal state
        // even though provider_quota is deliberately null and the provider
        // effect remains unknown.  Other post-response failures still require
        // a reconciled quota record before they can be treated as ordinary
        // ledger outcomes.  The error-classification guard below blocks the
        // next budget admission for the unreconciled quota case.
        if (
            request.terminal_state === 'POST_RESPONSE_PROCESSING_FAILURE' &&
            request.provider_quota === null &&
            request.error_classification !== 'PROVIDER_QUOTA_RECONCILIATION_FAILED'
        ) {
            fail('PROVIDER_QUOTA_RECONCILIATION_REQUIRED', 'a post-response failure has no reconciled provider quota evidence');
        }
        if (request.error_classification === 'PROVIDER_QUOTA_RECONCILIATION_FAILED') unresolvedQuotaDivergences.push(request);
    }
    if (quotaAdjudication !== null && typeof quotaAdjudicationSha256 !== 'string') {
        fail('QUOTA_ADJUDICATION_HASH_MISMATCH', 'budget admission requires a hash-bound quota adjudication artifact');
    }
    if (unresolvedQuotaDivergences.length) {
        if (quotaAdjudication === null) fail('PROVIDER_QUOTA_RECONCILIATION_REQUIRED', 'prior provider quota divergence requires explicit reconciliation');
        const expectedSource = requireExpectedStageDGitSourceBinding({ expectedSourceMainSha, expectedSourceMainTreeSha, testRuntimeAuthorization });
        validateQuotaAdjudication(quotaAdjudication, {
            ledger,
            quotaConfig: config,
            quotaConfigSha256,
            quotaAdjudicationSha256,
            predecessor: quotaAdjudicationPredecessor,
            predecessorSha256: quotaAdjudicationPredecessorSha256,
            now,
            expectedSourceMainSha: expectedSource.source_main_sha,
            expectedSourceMainTreeSha: expectedSource.source_main_tree_sha,
        });
    } else if (quotaAdjudication !== null) {
        fail('QUOTA_ADJUDICATION_STALE', 'quota adjudication is not permitted when the ledger has no unresolved provider divergence');
    }
    return summary;
}

function assertRequestBudget({ ledger, quotaConfig, quotaConfigSha256 = null, quotaAdjudication = null, quotaAdjudicationSha256 = null, quotaAdjudicationPredecessor = null, quotaAdjudicationPredecessorSha256 = null, expectedSourceMainSha = null, expectedSourceMainTreeSha = null, testRuntimeAuthorization = null, runId, now, requestedUnits = 1 }) {
    const config = validateQuotaConfiguration(quotaConfig, { now });
    assertToken(runId, 'run_id');
    assertUtc(now, 'budget now');
    assertNonNegativeInteger(requestedUnits, 'requestedUnits');
    if (requestedUnits !== config.expected_request_cost_credits || requestedUnits > config.max_requests_per_stage_d_run) {
        fail('REQUEST_BUDGET_DENIED', 'expected provider request cost is not bounded by the cycle contract');
    }
    assertBudgetLedgerValid(ledger, config, quotaAdjudication, { now, quotaConfigSha256, quotaAdjudicationSha256, quotaAdjudicationPredecessor, quotaAdjudicationPredecessorSha256, expectedSourceMainSha, expectedSourceMainTreeSha, testRuntimeAuthorization });
    const timestamped = ledger.requests.filter(request => requestIsConsumed(request) && request.transmitted_at !== null);
    const monthly = timestamped.filter(request => Date.parse(request.transmitted_at) >= Date.parse(config.period_start_at) && Date.parse(request.transmitted_at) < Date.parse(config.period_end_at));
    const day = now.slice(0, 10);
    const daily = timestamped.filter(request => request.transmitted_at.slice(0, 10) === day);
    const thisRun = monthly.filter(request => request.run_id === runId);
    const monthlyUsed = monthly.reduce((sum, request) => sum + request.quota_units_charged_or_assumed, 0);
    const dailyUsed = daily.reduce((sum, request) => sum + request.quota_units_charged_or_assumed, 0);
    const runUsed = thisRun.reduce((sum, request) => sum + request.quota_units_charged_or_assumed, 0);
    const conservativeProviderUsage = quotaAdjudication === null
        ? monthlyUsed
        : Math.max(monthlyUsed, quotaAdjudication.conservative_effective_provider_usage);
    if (conservativeProviderUsage + requestedUnits > config.automated_spend_limit) {
        fail('REQUEST_BUDGET_DENIED', 'monthly budget would cross the configured automated spend limit');
    }
    if (runUsed + requestedUnits > config.max_requests_per_stage_d_run) fail('REQUEST_BUDGET_DENIED', 'run request budget is exhausted');
    if (config.max_requests_per_day !== null && dailyUsed + requestedUnits > config.max_requests_per_day) {
        fail('REQUEST_BUDGET_DENIED', 'daily request budget is exhausted');
    }
    return Object.freeze({
        allowed: true,
        billing_period_id: config.billing_period_id,
        monthly_used: monthlyUsed,
        monthly_remaining_after_request: config.monthly_quota_limit - monthlyUsed - requestedUnits,
        conservative_provider_usage: conservativeProviderUsage,
        conservative_remaining_after_request: config.automated_spend_limit - conservativeProviderUsage - requestedUnits,
        automated_spend_limit: config.automated_spend_limit,
        expected_request_cost_credits: config.expected_request_cost_credits,
        daily_used: dailyUsed,
        run_used: runUsed,
    });
}

function latestReconciledProviderQuota(ledger) {
    return ledger.requests
        .filter(request => request.provider_quota?.reconciliation_status === 'RECONCILED')
        .sort((left, right) => Date.parse(left.response_received_at || left.transmitted_at) - Date.parse(right.response_received_at || right.transmitted_at))
        .at(-1)?.provider_quota || null;
}

function consumedQuotaUnitsInPeriod(ledger, config) {
    const periodStart = Date.parse(config.period_start_at);
    const periodEnd = Date.parse(config.period_end_at);
    return ledger.requests
        .filter(request => requestIsConsumed(request) && request.transmitted_at !== null)
        .filter(request => Date.parse(request.transmitted_at) >= periodStart && Date.parse(request.transmitted_at) < periodEnd)
        .reduce((sum, request) => sum + request.quota_units_charged_or_assumed, 0);
}

function validateTrustedQuotaEvidence(value, config) {
    if (value === null) return null;
    assertExactKeys(value, ['reported_used', 'reported_remaining', 'reported_last_cost', 'response_received_at'], 'quota adjudication trusted provider evidence');
    for (const field of ['reported_used', 'reported_remaining', 'reported_last_cost']) assertNonNegativeInteger(value[field], `quota adjudication ${field}`);
    assertUtc(value.response_received_at, 'quota adjudication trusted provider response_received_at');
    if (value.reported_used + value.reported_remaining !== config.monthly_quota_limit) fail('INVALID_QUOTA_ADJUDICATION', 'trusted provider quota evidence does not reconcile to the configured plan limit');
    if (value.reported_last_cost !== config.expected_request_cost_credits) fail('INVALID_QUOTA_ADJUDICATION', 'trusted provider quota evidence does not bind to the governed request cost');
    return Object.freeze({ ...value });
}

// A quota adjudication is deliberately not provider evidence.  It is an immutable,
// owner-controlled statement that the local Stage D accounting upper bound must be
// budgeted as consumed while the exact provider-side effect remains UNKNOWN.  Its
// ledger generation and quota-config bindings make it stale as soon as the governed
// facts change; it cannot be used as a generic quota override.
// eslint-disable-next-line complexity -- fail-closed validation enumerates every immutable adjudication binding.
function validateQuotaAdjudication(value, { ledger, quotaConfig, quotaConfigSha256 = null, quotaAdjudicationSha256 = null, predecessor = null, predecessorSha256 = null, now, expectedSourceMainSha = null, expectedSourceMainTreeSha = null } = {}) {
    const successor = value?.schema_version === QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION;
    assertExactKeys(
        value,
        [
            'adjudication_id',
            'schema_version',
            'provider',
            'accounting_epoch_id',
            'billing_period_id',
            'adjudicated_at',
            'adjudication_reason',
            'historical_request_id',
            'historical_run_id',
            'local_consumed_requests',
            'local_consumed_quota_units',
            'ledger_entry_count',
            'ledger_last_entry_hash',
            'last_trusted_provider_quota_evidence',
            'provider_exact_effect_known',
            'provider_effect_classification',
            'provider_quota_actual_effect',
            'conservative_usage_basis',
            'conservative_effective_provider_usage',
            'conservative_remaining_automatic_budget',
            'evidence_references',
            'quota_config_sha256',
            'source_main_sha',
            'source_main_tree_sha',
            'adjudication_policy_version',
            ...(successor ? ['predecessor_adjudication_id', 'predecessor_sha256', 'predecessor_source_main_sha', 'predecessor_source_main_tree_sha', 'supersession_reason'] : []),
        ],
        'Stage D quota adjudication'
    );
    if (![QUOTA_ADJUDICATION_SCHEMA_VERSION, QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION].includes(value.schema_version)) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication schema is invalid');
    if (!/^sqa_[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(value.adjudication_id || '')) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication ID is invalid');
    if (value.provider !== PROVIDER) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication provider is invalid');
    assertToken(value.accounting_epoch_id, 'quota adjudication accounting_epoch_id');
    assertUtc(value.adjudicated_at, 'quota adjudication adjudicated_at');
    assertToken(value.historical_request_id, 'quota adjudication historical_request_id');
    assertToken(value.historical_run_id, 'quota adjudication historical_run_id');
    for (const field of ['local_consumed_requests', 'local_consumed_quota_units', 'ledger_entry_count', 'conservative_effective_provider_usage', 'conservative_remaining_automatic_budget']) {
        assertNonNegativeInteger(value[field], `quota adjudication ${field}`);
    }
    if (!/^[a-f0-9]{64}$/.test(value.ledger_last_entry_hash || '')) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication ledger hash is invalid');
    assertSha256(value.quota_config_sha256, 'quota adjudication quota_config_sha256');
    assertGitObjectSha(value.source_main_sha, 'quota adjudication source_main_sha');
    assertGitObjectSha(value.source_main_tree_sha, 'quota adjudication source_main_tree_sha');
    assertExactKeys(value.evidence_references, ['classes', 'ledger_request_ids'], 'quota adjudication evidence_references');
    if (!Array.isArray(value.evidence_references.classes) || value.evidence_references.classes.length < 1 || value.evidence_references.classes.length > 16) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication evidence classes are invalid');
    if (!Array.isArray(value.evidence_references.ledger_request_ids) || value.evidence_references.ledger_request_ids.length < 1 || value.evidence_references.ledger_request_ids.length > 128) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication evidence request IDs are invalid');
    for (const item of [...value.evidence_references.classes, ...value.evidence_references.ledger_request_ids]) assertToken(item, 'quota adjudication evidence reference');
    if (value.adjudication_reason !== QUOTA_ADJUDICATION_REASON || value.adjudication_policy_version !== QUOTA_ADJUDICATION_POLICY_VERSION) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication policy identity is invalid');
    if (value.provider_exact_effect_known !== false || value.provider_quota_actual_effect !== 'UNKNOWN') fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication must preserve unknown provider effect');
    if (value.provider_effect_classification !== QUOTA_ADJUDICATION_EFFECT_CLASSIFICATION || value.conservative_usage_basis !== QUOTA_ADJUDICATION_USAGE_BASIS) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication conservative policy is invalid');
    const config = validateQuotaConfiguration(quotaConfig, { now });
    if (value.billing_period_id !== config.billing_period_id) fail('QUOTA_ADJUDICATION_PERIOD_MISMATCH', 'quota adjudication billing period does not match the governed quota configuration');
    if (typeof quotaConfigSha256 !== 'string' || value.quota_config_sha256 !== quotaConfigSha256) fail('QUOTA_ADJUDICATION_CONFIG_MISMATCH', 'quota adjudication quota configuration hash does not match the governed configuration');
    if (typeof quotaAdjudicationSha256 === 'string' && sha256Text(canonicalBytes(value)) !== quotaAdjudicationSha256) fail('QUOTA_ADJUDICATION_HASH_MISMATCH', 'quota adjudication bytes do not match the governed artifact hash');
    if ((expectedSourceMainSha === null) !== (expectedSourceMainTreeSha === null)) {
        fail('QUOTA_ADJUDICATION_SOURCE_MISMATCH', 'quota adjudication source binding requires both expected commit and tree objects');
    }
    if (expectedSourceMainSha !== null) {
        assertGitObjectSha(expectedSourceMainSha, 'expected quota adjudication source main SHA');
        assertGitObjectSha(expectedSourceMainTreeSha, 'expected quota adjudication source main tree SHA');
        if (value.source_main_sha !== expectedSourceMainSha || value.source_main_tree_sha !== expectedSourceMainTreeSha) {
            fail('QUOTA_ADJUDICATION_SOURCE_MISMATCH', 'quota adjudication source commit/tree does not match the trusted runtime source');
        }
    }
    if (successor) {
        assertToken(value.predecessor_adjudication_id, 'quota adjudication predecessor_adjudication_id');
        assertSha256(value.predecessor_sha256, 'quota adjudication predecessor_sha256');
        assertGitObjectSha(value.predecessor_source_main_sha, 'quota adjudication predecessor_source_main_sha');
        assertGitObjectSha(value.predecessor_source_main_tree_sha, 'quota adjudication predecessor_source_main_tree_sha');
        if (value.predecessor_adjudication_id === value.adjudication_id || (value.predecessor_source_main_sha === value.source_main_sha && value.predecessor_source_main_tree_sha === value.source_main_tree_sha) || value.supersession_reason !== 'SOURCE_BINDING_REFRESH_AFTER_REVIEWED_CODE_CHANGE') {
            fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication successor lineage is invalid');
        }
    }
    if (!ledger || value.accounting_epoch_id !== ledger.epoch?.epoch_id) fail('QUOTA_ADJUDICATION_EPOCH_MISMATCH', 'quota adjudication accounting epoch does not match the durable ledger');
    if (value.ledger_entry_count !== ledger.entries.length || value.ledger_last_entry_hash !== ledger.last_entry_hash) fail('QUOTA_ADJUDICATION_STALE', 'quota adjudication does not bind the current append-only ledger generation');
    const summary = ledgerUsageSummary(ledger);
    const localUnits = consumedQuotaUnitsInPeriod(ledger, config);
    if (value.local_consumed_requests !== summary.consumed_request_count || value.local_consumed_quota_units !== localUnits) fail('QUOTA_ADJUDICATION_LEDGER_MISMATCH', 'quota adjudication local consumption does not match the durable ledger');
    if (Date.parse(value.adjudicated_at) < Date.parse(config.period_start_at) || Date.parse(value.adjudicated_at) >= Date.parse(config.period_end_at) || Date.parse(value.adjudicated_at) > Date.parse(now)) fail('QUOTA_ADJUDICATION_PERIOD_MISMATCH', 'quota adjudication timestamp is outside the governed current period');
    const unresolved = ledger.requests.filter(request => request.error_classification === 'PROVIDER_QUOTA_RECONCILIATION_FAILED');
    if (unresolved.length !== 1 || unresolved[0].request_id !== value.historical_request_id || unresolved[0].run_id !== value.historical_run_id) fail('QUOTA_ADJUDICATION_STALE', 'quota adjudication does not cover exactly the current unresolved quota divergence');
    if (!value.evidence_references.ledger_request_ids.includes(value.historical_request_id)) fail('INVALID_QUOTA_ADJUDICATION', 'quota adjudication evidence does not reference the historical request');
    const historical = unresolved[0];
    if (!requestIsConsumed(historical) || historical.quota_units_charged_or_assumed !== EXPECTED_REQUEST_COST_CREDITS || historical.provider_quota !== null) fail('QUOTA_ADJUDICATION_EVIDENCE_INVALID', 'historical quota divergence is not a consumed unresolved request');
    const trusted = latestReconciledProviderQuota(ledger);
    const validatedTrusted = validateTrustedQuotaEvidence(value.last_trusted_provider_quota_evidence, config);
    if ((trusted === null) !== (validatedTrusted === null)) fail('QUOTA_ADJUDICATION_EVIDENCE_INVALID', 'quota adjudication trusted provider evidence does not match the ledger');
    if (trusted && (trusted.reported_used !== validatedTrusted.reported_used || trusted.reported_remaining !== validatedTrusted.reported_remaining || trusted.reported_last_cost !== validatedTrusted.reported_last_cost)) fail('QUOTA_ADJUDICATION_EVIDENCE_INVALID', 'quota adjudication trusted provider evidence differs from the ledger');
    const trustedUsed = validatedTrusted?.reported_used || 0;
    if (value.conservative_effective_provider_usage < Math.max(localUnits, trustedUsed)) fail('QUOTA_ADJUDICATION_UNSAFE', 'conservative provider usage would undercount known consumed evidence');
    if (value.conservative_effective_provider_usage > config.monthly_quota_limit) fail('QUOTA_ADJUDICATION_UNSAFE', 'conservative provider usage exceeds the configured plan limit');
    if (value.conservative_remaining_automatic_budget !== config.automated_spend_limit - value.conservative_effective_provider_usage) fail('QUOTA_ADJUDICATION_UNSAFE', 'conservative remaining automatic budget does not reconcile to the configured ceiling');
    // A v2 statement has no standalone meaning: every admission path must
    // provide and validate its immutable direct v1 predecessor.  This keeps
    // in-memory budget callers fail-closed too, rather than relying on only
    // the trust-root reader to supply lineage evidence.
    if (successor) {
        if (predecessor === null) fail('QUOTA_ADJUDICATION_LINEAGE_INVALID', 'quota adjudication successor requires its immutable predecessor');
        if (typeof predecessor !== 'object' || Array.isArray(predecessor)) fail('QUOTA_ADJUDICATION_LINEAGE_INVALID', 'quota adjudication successor predecessor is malformed');
        assertSha256(predecessorSha256, 'quota adjudication successor predecessor_sha256 binding');
        const prior = validateQuotaAdjudication(predecessor, {
            ledger,
            quotaConfig: config,
            quotaConfigSha256,
            quotaAdjudicationSha256: predecessorSha256,
            now,
        });
        if (prior.schema_version !== QUOTA_ADJUDICATION_SCHEMA_VERSION
            || prior.adjudication_id !== value.predecessor_adjudication_id
            || value.predecessor_sha256 !== predecessorSha256
            || prior.source_main_sha !== value.predecessor_source_main_sha
            || prior.source_main_tree_sha !== value.predecessor_source_main_tree_sha
            || prior.accounting_epoch_id !== value.accounting_epoch_id
            || prior.billing_period_id !== value.billing_period_id
            || prior.quota_config_sha256 !== value.quota_config_sha256
            || prior.ledger_entry_count !== value.ledger_entry_count
            || prior.ledger_last_entry_hash !== value.ledger_last_entry_hash
            || prior.conservative_effective_provider_usage > value.conservative_effective_provider_usage
            || Date.parse(prior.adjudicated_at) > Date.parse(value.adjudicated_at)) {
            fail('QUOTA_ADJUDICATION_LINEAGE_INVALID', 'quota adjudication successor does not preserve its immutable predecessor');
        }
    }
    if (quotaAdjudicationSha256 !== null && typeof quotaAdjudicationSha256 !== 'string') fail('QUOTA_ADJUDICATION_HASH_MISMATCH', 'quota adjudication hash binding is invalid');
    return Object.freeze({
        ...value,
        evidence_references: Object.freeze({
            classes: Object.freeze([...value.evidence_references.classes]),
            ledger_request_ids: Object.freeze([...value.evidence_references.ledger_request_ids]),
        }),
        last_trusted_provider_quota_evidence: validatedTrusted,
    });
}

function createStageDQuotaAdjudication({ ledger, quotaConfig, quotaConfigSha256, historicalRequestId, sourceMainSha, sourceMainTreeSha, testRuntimeAuthorization = null, adjudicatedAt, adjudicationId } = {}) {
    const now = adjudicatedAt;
    const config = validateQuotaConfiguration(quotaConfig, { now });
    const source = requireExpectedStageDGitSourceBinding({ expectedSourceMainSha: sourceMainSha, expectedSourceMainTreeSha: sourceMainTreeSha, testRuntimeAuthorization });
    const summary = ledgerUsageSummary(ledger);
    const unresolved = ledger.requests.filter(request => request.error_classification === 'PROVIDER_QUOTA_RECONCILIATION_FAILED');
    const historical = ledger.requests.find(request => request.request_id === historicalRequestId);
    if (unresolved.length !== 1 || !historical || unresolved[0].request_id !== historicalRequestId) fail('QUOTA_ADJUDICATION_EVIDENCE_INVALID', 'offline quota adjudication requires exactly one specified unresolved historical divergence');
    const localUnits = consumedQuotaUnitsInPeriod(ledger, config);
    const trusted = latestReconciledProviderQuota(ledger);
    const effectiveUsage = Math.max(localUnits, trusted?.reported_used || 0);
    const artifact = {
        adjudication_id: adjudicationId,
        schema_version: QUOTA_ADJUDICATION_SCHEMA_VERSION,
        provider: PROVIDER,
        accounting_epoch_id: ledger.epoch.epoch_id,
        billing_period_id: config.billing_period_id,
        adjudicated_at: adjudicatedAt,
        adjudication_reason: QUOTA_ADJUDICATION_REASON,
        historical_request_id: historicalRequestId,
        historical_run_id: historical.run_id,
        local_consumed_requests: summary.consumed_request_count,
        local_consumed_quota_units: localUnits,
        ledger_entry_count: ledger.entries.length,
        ledger_last_entry_hash: ledger.last_entry_hash,
        last_trusted_provider_quota_evidence: trusted === null ? null : {
            reported_used: trusted.reported_used,
            reported_remaining: trusted.reported_remaining,
            reported_last_cost: trusted.reported_last_cost,
            response_received_at: ledger.requests.find(request => request.provider_quota === trusted)?.response_received_at || null,
        },
        provider_exact_effect_known: false,
        provider_effect_classification: QUOTA_ADJUDICATION_EFFECT_CLASSIFICATION,
        provider_quota_actual_effect: 'UNKNOWN',
        conservative_usage_basis: QUOTA_ADJUDICATION_USAGE_BASIS,
        conservative_effective_provider_usage: effectiveUsage,
        conservative_remaining_automatic_budget: config.automated_spend_limit - effectiveUsage,
        evidence_references: {
            classes: ['REQUEST_LEDGER', 'HISTORICAL_TERMINAL_RECORD', 'OWNER_OFFLINE_CONSERVATIVE_POLICY'],
            ledger_request_ids: ledger.requests.map(request => request.request_id).sort(),
        },
        quota_config_sha256: quotaConfigSha256,
        source_main_sha: source.source_main_sha,
        source_main_tree_sha: source.source_main_tree_sha,
        adjudication_policy_version: QUOTA_ADJUDICATION_POLICY_VERSION,
    };
    return validateQuotaAdjudication(artifact, {
        ledger,
        quotaConfig: config,
        quotaConfigSha256,
        expectedSourceMainSha: source.source_main_sha,
        expectedSourceMainTreeSha: source.source_main_tree_sha,
        now,
    });
}

// A source refresh is an append-only lineage transition, never a replacement:
// it carries the predecessor's conservative floor forward and can only be used
// while the same ledger generation and billing period remain in force.
function createStageDQuotaAdjudicationSuccessor({ ledger, quotaConfig, quotaConfigSha256, predecessor, predecessorSha256, sourceMainSha, sourceMainTreeSha, testRuntimeAuthorization = null, adjudicatedAt, adjudicationId } = {}) {
    const config = validateQuotaConfiguration(quotaConfig, { now: adjudicatedAt });
    const source = requireExpectedStageDGitSourceBinding({ expectedSourceMainSha: sourceMainSha, expectedSourceMainTreeSha: sourceMainTreeSha, testRuntimeAuthorization });
    const prior = validateQuotaAdjudication(predecessor, { ledger, quotaConfig: config, quotaConfigSha256, quotaAdjudicationSha256: predecessorSha256, now: adjudicatedAt });
    if (prior.schema_version !== QUOTA_ADJUDICATION_SCHEMA_VERSION) fail('QUOTA_ADJUDICATION_LINEAGE_INVALID', 'only an immutable v1 adjudication can be refreshed');
    if (prior.source_main_sha === source.source_main_sha && prior.source_main_tree_sha === source.source_main_tree_sha) fail('QUOTA_ADJUDICATION_LINEAGE_INVALID', 'successor requires a distinct reviewed source binding');
    const localUnits = consumedQuotaUnitsInPeriod(ledger, config);
    const trusted = latestReconciledProviderQuota(ledger);
    const effectiveUsage = Math.max(localUnits, trusted?.reported_used || 0, prior.conservative_effective_provider_usage);
    const successor = {
        ...prior,
        adjudication_id: adjudicationId,
        schema_version: QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION,
        adjudicated_at: adjudicatedAt,
        local_consumed_requests: ledgerUsageSummary(ledger).consumed_request_count,
        local_consumed_quota_units: localUnits,
        ledger_entry_count: ledger.entries.length,
        ledger_last_entry_hash: ledger.last_entry_hash,
        conservative_effective_provider_usage: effectiveUsage,
        conservative_remaining_automatic_budget: config.automated_spend_limit - effectiveUsage,
        source_main_sha: source.source_main_sha,
        source_main_tree_sha: source.source_main_tree_sha,
        predecessor_adjudication_id: prior.adjudication_id,
        predecessor_sha256: predecessorSha256,
        predecessor_source_main_sha: prior.source_main_sha,
        predecessor_source_main_tree_sha: prior.source_main_tree_sha,
        supersession_reason: 'SOURCE_BINDING_REFRESH_AFTER_REVIEWED_CODE_CHANGE',
    };
    return validateQuotaAdjudication(successor, { ledger, quotaConfig: config, quotaConfigSha256, predecessor: prior, predecessorSha256, expectedSourceMainSha: source.source_main_sha, expectedSourceMainTreeSha: source.source_main_tree_sha, now: adjudicatedAt });
}

function isDirectQuotaAdjudicationSuccessor(successor, predecessor, predecessorSha256) {
    return successor?.schema_version === QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION
        && predecessor?.schema_version === QUOTA_ADJUDICATION_SCHEMA_VERSION
        && successor.predecessor_adjudication_id === predecessor.adjudication_id
        && successor.predecessor_sha256 === predecessorSha256
        && successor.predecessor_source_main_sha === predecessor.source_main_sha
        && successor.predecessor_source_main_tree_sha === predecessor.source_main_tree_sha;
}

function quotaAdjudicationSuccessorFileName(predecessorSha256) {
    assertSha256(predecessorSha256, 'quota adjudication successor predecessor_sha256');
    return `stage-d-quota-adjudication-successor-${predecessorSha256}.json`;
}

function readQuotaAdjudicationArtifacts(trustDescriptor) {
    return fs.readdirSync(directoryFdPath(trustDescriptor.fd))
        .filter(name => QUOTA_ADJUDICATION_FILE_PATTERN.test(name))
        .map(name => {
            const observed = readRegularFileBytes(scopedPath(trustDescriptor.fd, name), 'Stage D quota adjudication', { immutable: true });
            return Object.freeze({
                name,
                bytes: observed.bytes,
                sha256: sha256Text(observed.bytes),
                value: parseCanonicalJsonBytes(observed.bytes, 'Stage D quota adjudication'),
            });
        });
}

// eslint-disable-next-line complexity -- trust-root lineage admission enumerates fail-closed cases.
function readBoundQuotaAdjudication({ quotaAdjudicationPath, ledgerRoot, runLockTrustRoot, expectedSha256 = null, ledger, quotaConfig, quotaConfigSha256, expectedSourceMainSha = null, expectedSourceMainTreeSha = null, testRuntimeAuthorization = null, now } = {}) {
    if (typeof quotaAdjudicationPath !== 'string' || !quotaAdjudicationPath.trim()) fail('INVALID_QUOTA_ADJUDICATION', 'quotaAdjudicationPath is required');
    if (expectedSha256 !== null) assertSha256(expectedSha256, 'quota adjudication sha256');
    const expectedSource = requireExpectedStageDGitSourceBinding({ expectedSourceMainSha, expectedSourceMainTreeSha, testRuntimeAuthorization });
    const trustDescriptor = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot);
    try {
        const resolvedPath = path.resolve(quotaAdjudicationPath);
        if (!isDirectChild(trustDescriptor.path, resolvedPath)) fail('UNTRUSTED_QUOTA_ADJUDICATION', 'quota adjudication must be a direct child of the external runtime trust root');
        const artifactName = path.basename(resolvedPath);
        if (!QUOTA_ADJUDICATION_FILE_PATTERN.test(artifactName)) fail('UNTRUSTED_QUOTA_ADJUDICATION', 'quota adjudication filename is outside the governed namespace');
        const artifacts = readQuotaAdjudicationArtifacts(trustDescriptor);
        const selected = artifacts.find(entry => entry.name === artifactName);
        if (!selected) fail('UNTRUSTED_QUOTA_ADJUDICATION', 'quota adjudication disappeared during trusted read');
        const observedSha256 = selected.sha256;
        const value = selected.value;
        const currentPeriod = artifacts.filter(entry => entry.name !== artifactName
            && entry.value.accounting_epoch_id === ledger?.epoch?.epoch_id
            && entry.value.billing_period_id === quotaConfig?.billing_period_id);
        const predecessors = currentPeriod.filter(entry => isDirectQuotaAdjudicationSuccessor(value, entry.value, entry.sha256));
        if (value.schema_version === QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION) {
            if (predecessors.length !== 1 || currentPeriod.length !== 1) fail('QUOTA_ADJUDICATION_CONFLICT', 'quota adjudication successor lineage is missing, duplicated, or conflicted');
        } else if (currentPeriod.length !== 0) {
            fail('QUOTA_ADJUDICATION_CONFLICT', 'a successor exists or the current quota adjudication namespace conflicts');
        }
        if (expectedSha256 !== null && observedSha256 !== expectedSha256) fail('AUTHORIZATION_QUOTA_ADJUDICATION_MISMATCH', 'authorization quota adjudication hash does not match the bytes read from the governed artifact');
        const predecessor = predecessors[0] || null;
        return Object.freeze({ value: validateQuotaAdjudication(value, { ledger, quotaConfig, quotaConfigSha256, quotaAdjudicationSha256: observedSha256, predecessor: predecessor?.value || null, predecessorSha256: predecessor?.sha256 || null, expectedSourceMainSha: expectedSource.source_main_sha, expectedSourceMainTreeSha: expectedSource.source_main_tree_sha, now }), sha256: observedSha256, predecessor: predecessor?.value || null, predecessorSha256: predecessor?.sha256 || null, path: resolvedPath });
    } finally {
        closeDirectoryDescriptor(trustDescriptor);
    }
}

function persistStageDQuotaAdjudication({ artifactPath, ledgerRoot, runLockTrustRoot, artifact } = {}) {
    if (typeof artifactPath !== 'string' || !artifactPath.trim()) fail('INVALID_QUOTA_ADJUDICATION', 'artifactPath is required');
    const trustDescriptor = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot);
    try {
        const resolvedPath = path.resolve(artifactPath);
        if (!isDirectChild(trustDescriptor.path, resolvedPath)) fail('UNTRUSTED_QUOTA_ADJUDICATION', 'quota adjudication output must be a direct child of the external runtime trust root');
        if (!QUOTA_ADJUDICATION_FILE_PATTERN.test(path.basename(resolvedPath))) fail('UNTRUSTED_QUOTA_ADJUDICATION', 'quota adjudication filename is outside the governed namespace');
        if (artifact.schema_version === QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION
            && path.basename(resolvedPath) !== quotaAdjudicationSuccessorFileName(artifact.predecessor_sha256)) {
            fail('QUOTA_ADJUDICATION_LINEAGE_INVALID', 'quota adjudication successor filename must be deterministic from its immutable predecessor');
        }
        const currentPeriod = readQuotaAdjudicationArtifacts(trustDescriptor).filter(entry => entry.value.accounting_epoch_id === artifact.accounting_epoch_id && entry.value.billing_period_id === artifact.billing_period_id);
        const predecessors = currentPeriod.filter(entry => isDirectQuotaAdjudicationSuccessor(artifact, entry.value, entry.sha256));
        if (artifact.schema_version === QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION) {
            if (predecessors.length !== 1 || currentPeriod.length !== 1) fail('QUOTA_ADJUDICATION_CONFLICT', 'quota adjudication successor must have exactly one immutable direct predecessor');
        } else if (currentPeriod.length !== 0) {
            fail('QUOTA_ADJUDICATION_CONFLICT', 'multiple quota adjudications exist for the current accounting epoch and billing period');
        }
        // 扫描者只能看见写完的证据。同目录硬链接原子发布，且不会覆盖竞争者。
        const staging = fs.mkdtempSync(scopedPath(trustDescriptor.fd, '.quota-adjudication-'));
        const stagedArtifact = path.join(staging, 'artifact.json');
        try {
            writeExclusiveImmutable(stagedArtifact, artifact, 'Stage D quota adjudication');
            try {
                fs.linkSync(stagedArtifact, scopedPath(trustDescriptor.fd, path.basename(resolvedPath)));
            } catch (error) {
                if (error?.code === 'EEXIST') fail('QUOTA_ADJUDICATION_CONFLICT', 'quota adjudication successor claim already exists');
                throw error;
            }
        } finally {
            fs.rmSync(stagedArtifact, { force: true });
            fs.rmdirSync(staging);
        }
        fsyncDirectoryFd(trustDescriptor.fd);
        return Object.freeze({ path: resolvedPath, sha256: sha256Text(canonicalBytes(artifact)) });
    } finally {
        closeDirectoryDescriptor(trustDescriptor);
    }
}

function reconcileProviderQuotaHeaders({ headers, quotaConfig, expectedRequestCostCredits, localConsumedAfterRequest, previousProviderQuota = null } = {}) {
    const config = validateQuotaConfiguration(quotaConfig);
    assertNonNegativeInteger(expectedRequestCostCredits, 'expectedRequestCostCredits');
    assertNonNegativeInteger(localConsumedAfterRequest, 'localConsumedAfterRequest');
    if (expectedRequestCostCredits !== config.expected_request_cost_credits) fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider request cost does not match the governed cost model');
    const rawHeaders = sanitizeProviderHeaders(headers);
    for (const header of REQUIRED_QUOTA_HEADERS) {
        if (!Object.prototype.hasOwnProperty.call(rawHeaders, header) || !/^\d+$/.test(rawHeaders[header])) {
            fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', `provider quota header ${header} is missing or malformed`);
        }
    }
    const reportedUsed = Number(rawHeaders['x-requests-used']);
    const reportedRemaining = Number(rawHeaders['x-requests-remaining']);
    const reportedLastCost = Number(rawHeaders['x-requests-last']);
    if (reportedUsed + reportedRemaining !== config.monthly_quota_limit) {
        fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider used and remaining headers do not reconcile to the configured plan limit');
    }
    if (reportedLastCost !== expectedRequestCostCredits) {
        fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider x-requests-last does not match the expected request cost');
    }
    if (reportedUsed < localConsumedAfterRequest) {
        fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider used balance is lower than local consumed accounting');
    }
    const localSafeRemaining = config.automated_spend_limit - localConsumedAfterRequest;
    if (reportedRemaining < localSafeRemaining) {
        fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider remaining balance is below the local safe budget expectation');
    }
    if (previousProviderQuota) {
        if (reportedUsed !== previousProviderQuota.reported_used + expectedRequestCostCredits || reportedRemaining !== previousProviderQuota.reported_remaining - expectedRequestCostCredits) {
            fail('PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider quota headers diverge from the prior reconciled response');
        }
    }
    return validateProviderQuotaRecord({
        raw_headers: rawHeaders,
        reported_used: reportedUsed,
        reported_remaining: reportedRemaining,
        reported_last_cost: reportedLastCost,
        expected_request_cost_credits: expectedRequestCostCredits,
        reconciliation_status: 'RECONCILED',
    });
}

function ensureEvidenceChildDirectory(rootDescriptor, name, label) {
    try {
        return openChildDirectoryDescriptor(rootDescriptor.fd, name, label);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        fs.mkdirSync(scopedPath(rootDescriptor.fd, name), { mode: 0o700 });
        fsyncDirectoryFd(rootDescriptor.fd);
        return openChildDirectoryDescriptor(rootDescriptor.fd, name, label);
    }
}

const FAILURE_DIAGNOSTIC_SCHEMA_VERSION = 'footballprediction-stage-d-failure-diagnostic/v1';
const FAILURE_DIAGNOSTIC_MAX_BYTES = 4096;
const FAILURE_DIAGNOSTIC_HEADER_MAX_BYTES = 1024;
const TRANSPORT_FAILURE_DIAGNOSTIC_SCHEMA_VERSION = 'footballprediction-stage-d-transport-failure-diagnostic/v1';
const TRANSPORT_FAILURE_DIAGNOSTIC_MAX_BYTES = 4096;
const TRANSPORT_FAILURE_DIAGNOSTIC_ERROR_CODE_MAX_BYTES = 128;
const TRANSPORT_FAILURE_DIAGNOSTIC_SYSCALL_MAX_BYTES = 64;
const TRANSPORT_FAILURE_PHASE = 'UNKNOWN_POST_BOUNDARY';
const POST_RESPONSE_FAILURE_DIAGNOSTIC_SCHEMA_VERSION = 'footballprediction-stage-d-post-response-failure-diagnostic/v1';
const POST_RESPONSE_FAILURE_DIAGNOSTIC_MAX_BYTES = 4096;
const POST_RESPONSE_FAILURE_PHASES = new Set(['RAW_PERSISTENCE', 'RESPONSE_TIME_VALIDATION', 'QUOTA_RECONCILIATION', 'RECEIPT_PERSISTENCE']);
const POST_RESPONSE_FAILURE_CODES = new Map([
    ['RAW_PERSISTENCE_FAILED', 'successful response RAW evidence persistence failed'],
    ['PROVIDER_RESPONSE_TIME_INVALID', 'provider response time does not bind to the approved accounting window'],
    ['PROVIDER_QUOTA_RECONCILIATION_FAILED', 'provider quota reconciliation failed after response capture'],
    ['RECEIPT_PERSISTENCE_FAILED', 'successful response receipt persistence failed'],
]);
const POST_RESPONSE_FAILURE_CODES_BY_PHASE = new Map([
    ['RAW_PERSISTENCE', 'RAW_PERSISTENCE_FAILED'],
    ['RESPONSE_TIME_VALIDATION', 'PROVIDER_RESPONSE_TIME_INVALID'],
    ['QUOTA_RECONCILIATION', 'PROVIDER_QUOTA_RECONCILIATION_FAILED'],
    ['RECEIPT_PERSISTENCE', 'RECEIPT_PERSISTENCE_FAILED'],
]);
const SAFE_TRANSPORT_ERROR_CODES = new Set([
    'EADDRNOTAVAIL', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'EAI_NONAME', 'ECONNABORTED',
    'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'EPROTO',
    'ETIMEDOUT', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);
const SAFE_TRANSPORT_SYSCALLS = new Set([
    'connect', 'end', 'getaddrinfo', 'lookup', 'read', 'socket', 'tls', 'write',
]);
const FAILURE_DIAGNOSTIC_HEADER_ALLOWLIST = new Set([
    'content-type', 'date', 'server', 'via', 'x-request-id', 'request-id',
    'x-correlation-id', 'cf-ray', 'x-requests-used', 'x-requests-remaining', 'x-requests-last',
]);

const FAILURE_DIAGNOSTIC_JSON_FIELD_ALLOWLIST = new Set(['code', 'message', 'status', 'type', 'title']);

function utf8Prefix(value, maximumBytes) {
    let result = '';
    let size = 0;
    for (const character of value) {
        const characterSize = Buffer.byteLength(character, 'utf8');
        if (size + characterSize > maximumBytes) break;
        result += character;
        size += characterSize;
    }
    return result;
}

function boundedFailureDiagnosticText(value, maximumBytes) {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length <= maximumBytes) return value;
    const marker = '[TRUNCATED]';
    return `${utf8Prefix(value, maximumBytes - Buffer.byteLength(marker, 'utf8'))}${marker}`;
}

function sanitizeFailureDiagnosticHeaders(headers = {}, redactionValues = []) {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
    return Object.fromEntries(Object.entries(headers)
        .filter(([key, value]) => FAILURE_DIAGNOSTIC_HEADER_ALLOWLIST.has(String(key).toLowerCase()) && typeof value === 'string')
        .map(([key, value]) => [
            String(key).toLowerCase(),
            boundedFailureDiagnosticText(redactFailureDiagnosticText(String(value).replace(/[\r\n]/g, ' '), redactionValues), FAILURE_DIAGNOSTIC_HEADER_MAX_BYTES),
        ]));
}

function redactFailureDiagnosticText(value, redactionValues = []) {
    let text = String(value ?? '');
    for (const secret of redactionValues) {
        if (typeof secret === 'string' && secret) text = text.split(secret).join('[REDACTED]');
    }
    return text
        // Preserve syntactically valid JSON while redacting quoted values for every
        // credential-bearing field class before the bounded payload is persisted.
        .replace(/((?:"(?:api[_-]?key|access[_-]?token|token|password|secret|authorization|proxy-authorization|cookie|set-cookie)"|'(?:api[_-]?key|access[_-]?token|token|password|secret|authorization|proxy-authorization|cookie|set-cookie)')\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[REDACTED]"')
        .replace(/(?:proxy-)?authorization\s*:\s*[^\r\n;]+/gi, '[REDACTED_HEADER]')
        .replace(/(?:set-)?cookie\s*:\s*[^\r\n;]+/gi, '[REDACTED_HEADER]')
        .replace(/((?:api[_-]?key|access[_-]?token|token|password|secret|authorization|proxy-authorization|cookie|set-cookie)\s*(?:=|:|%3[dD])\s*)([^\s,;"'&]+)/gi, '$1[REDACTED]')
        .replace(/(bearer\s+)([^\s,;"']+)/gi, '$1[REDACTED]')
        .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@');
}

// Transport errors are not serialized as Error objects.  Node's network errors
// commonly carry useful direct fields (code, message and syscall), but Error
// also exposes stack/cause surfaces that may contain arbitrary request or
// credential material.  Reading only own data properties avoids invoking a
// caller-provided getter and keeps nested/cause objects outside the evidence
// contract entirely.
function readOwnDataProperty(value, key) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return undefined;
    return descriptor.value;
}

function sanitizeTransportDiagnosticText(value, maximumBytes, redactionValues) {
    if (typeof value !== 'string') return null;
    const normalized = [...value].map(character => {
        const codePoint = character.codePointAt(0);
        return codePoint <= 0x1f || codePoint === 0x7f ? ' ' : character;
    }).join('');
    return boundedFailureDiagnosticText(redactFailureDiagnosticText(normalized, redactionValues), maximumBytes);
}

function safeTransportDiagnosticErrorCode(error, redactionValues) {
    const value = sanitizeTransportDiagnosticText(
        readOwnDataProperty(error, 'code'),
        TRANSPORT_FAILURE_DIAGNOSTIC_ERROR_CODE_MAX_BYTES,
        redactionValues,
    );
    return value !== null && SAFE_TRANSPORT_ERROR_CODES.has(value) ? value : null;
}

function safeTransportDiagnosticSyscall(error, redactionValues) {
    const value = sanitizeTransportDiagnosticText(
        readOwnDataProperty(error, 'syscall'),
        TRANSPORT_FAILURE_DIAGNOSTIC_SYSCALL_MAX_BYTES,
        redactionValues,
    );
    return value !== null && SAFE_TRANSPORT_SYSCALLS.has(value) ? value : null;
}

function reviewedTransportFailureProvenance(transport) {
    const isProviderTransport = transport?.network_capability === 'provider';
    return Object.freeze({
        network_capability: isProviderTransport ? 'provider' : 'none',
        proxy_contract: isProviderTransport && transport.proxy_contract === STAGE_D_STABLE_PROXY_CONTRACT
            ? STAGE_D_STABLE_PROXY_CONTRACT
            : null,
    });
}

function safeJsonFailureDiagnosticText(rawText, redactionValues) {
    let parsed;
    try { parsed = JSON.parse(rawText); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const safe = Object.fromEntries(Object.entries(parsed)
        .filter(([key, value]) => FAILURE_DIAGNOSTIC_JSON_FIELD_ALLOWLIST.has(key) && typeof value === 'string')
        .map(([key, value]) => [key, redactFailureDiagnosticText(value, redactionValues)]));
    return JSON.stringify(safe);
}

function boundedFailureDiagnosticPayload(rawText, redactionValues) {
    const jsonText = safeJsonFailureDiagnosticText(rawText, redactionValues);
    const sanitized = jsonText === null ? redactFailureDiagnosticText(rawText, redactionValues) : jsonText;
    const bytes = Buffer.from(sanitized, 'utf8');
    const truncated = bytes.length > FAILURE_DIAGNOSTIC_MAX_BYTES;
    const text = truncated ? utf8Prefix(sanitized, FAILURE_DIAGNOSTIC_MAX_BYTES) : sanitized;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* UTF-8 diagnostics are valid evidence */ }
    const source = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    return Object.freeze({
        encoding: jsonText === null ? 'utf8' : 'json',
        truncated,
        text,
        error_code: typeof source.code === 'string' ? redactFailureDiagnosticText(source.code, redactionValues) : null,
        error_message: typeof source.message === 'string' ? redactFailureDiagnosticText(source.message, redactionValues) : null,
    });
}

function safeObservedQuotaHeaders(headers = {}) {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
    let names;
    try {
        names = Object.getOwnPropertyNames(headers);
    } catch {
        return {};
    }
    const observed = {};
    for (const name of names) {
        const normalizedName = String(name).toLowerCase();
        if (!REQUIRED_QUOTA_HEADERS.includes(normalizedName)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(headers, name);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) continue;
        const value = descriptor.value;
        const normalizedValue = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
        // Only bounded decimal values are safe to retain as observed quota
        // evidence.  Missing or malformed values are represented by the
        // diagnostic error code, never by an untrusted header string.
        if (/^\d{1,32}$/.test(normalizedValue)) observed[normalizedName] = normalizedValue;
    }
    return observed;
}

function safePostResponseTransportProvenance(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const host = readOwnDataProperty(value, 'canonical_provider_host');
    const tls = readOwnDataProperty(value, 'tls_validation');
    if (host !== 'api.the-odds-api.com' || tls !== 'REJECT_UNAUTHORIZED') return null;
    return Object.freeze({ canonical_provider_host: host, tls_validation: tls });
}

function withEvidenceDirectories(persistor, callback) {
    const rootDescriptor = openTrustedDirectoryDescriptor(persistor.root, 'Stage D evidence root', persistor.root_identity);
    let rawDescriptor;
    let receiptDescriptor;
    let failureDiagnosticDescriptor;
    try {
        rawDescriptor = openChildDirectoryDescriptor(rootDescriptor.fd, 'raw', 'Stage D RAW root', persistor.raw_identity);
        receiptDescriptor = openChildDirectoryDescriptor(rootDescriptor.fd, 'receipts', 'Stage D receipt root', persistor.receipt_identity);
        failureDiagnosticDescriptor = openChildDirectoryDescriptor(rootDescriptor.fd, 'failure-diagnostics', 'Stage D failure diagnostic root', persistor.failure_diagnostic_identity);
        return callback({ rootDescriptor, rawDescriptor, receiptDescriptor, failureDiagnosticDescriptor });
    } finally {
        closeDirectoryDescriptor(failureDiagnosticDescriptor);
        closeDirectoryDescriptor(receiptDescriptor);
        closeDirectoryDescriptor(rawDescriptor);
        closeDirectoryDescriptor(rootDescriptor);
    }
}

function createStageDEvidencePersistence({ evidenceRoot, testHooks = null, redactionValues = [] } = {}) {
    if (typeof evidenceRoot !== 'string' || !evidenceRoot.trim()) fail('INVALID_EVIDENCE_ROOT', 'evidenceRoot is required');
    if (!Array.isArray(redactionValues) || redactionValues.some(value => typeof value !== 'string')) fail('INVALID_EVIDENCE_PERSISTENCE', 'redactionValues must be a string array');
    if (testHooks !== null && process.env.NODE_ENV !== 'test') fail('INVALID_EVIDENCE_PERSISTENCE', 'test hooks are test-only');
    let testFault = null;
    let testFaultAuthorityRoot = null;
    if (testHooks !== null) {
        assertPlainObject(testHooks, 'testHooks');
        if (testHooks.fault === 'RAW_ROOT_SWAP' || testHooks.fault === 'RAW_PERSISTENCE_FAILURE' || testHooks.fault === 'FAILURE_DIAGNOSTIC_ROOT_SWAP') assertExactKeys(testHooks, ['fault'], 'testHooks');
        else if (testHooks.fault === 'AUTHORITY_ROOT_SWAP_BEFORE_RECEIPT') {
            assertExactKeys(testHooks, ['fault', 'authorityRoot'], 'testHooks');
            if (typeof testHooks.authorityRoot !== 'string' || !testHooks.authorityRoot.trim()) fail('INVALID_EVIDENCE_PERSISTENCE', 'authorityRoot is required for the declarative test fault');
            testFaultAuthorityRoot = path.resolve(testHooks.authorityRoot);
        } else {
            fail('INVALID_EVIDENCE_PERSISTENCE', 'testHooks.fault must be a supported declarative fault descriptor');
        }
        testFault = testHooks.fault;
    }
    const root = path.resolve(evidenceRoot);
    const rootDescriptor = openTrustedDirectoryDescriptor(root, 'Stage D evidence root');
    let rawDescriptor;
    let receiptDescriptor;
    let failureDiagnosticDescriptor;
    let testFaultApplied = false;
    const applyTestFault = fault => {
        if (testFault !== fault || testFaultApplied) return;
        if (fault === 'RAW_PERSISTENCE_FAILURE') {
            testFaultApplied = true;
            fail('RAW_PERSISTENCE_FAILED', 'declarative RAW persistence failure');
        } else if (fault === 'RAW_ROOT_SWAP' || fault === 'FAILURE_DIAGNOSTIC_ROOT_SWAP') {
            const moved = `${root}.moved`;
            if (fs.existsSync(moved)) fail('INVALID_EVIDENCE_PERSISTENCE', 'declarative RAW root swap target already exists');
            fs.renameSync(root, moved);
            fs.mkdirSync(root, { mode: 0o700 });
        } else if (fault === 'AUTHORITY_ROOT_SWAP_BEFORE_RECEIPT') {
            const moved = `${testFaultAuthorityRoot}.moved`;
            if (fs.existsSync(moved)) fail('INVALID_EVIDENCE_PERSISTENCE', 'declarative authority root swap target already exists');
            fs.renameSync(testFaultAuthorityRoot, moved);
            fs.mkdirSync(testFaultAuthorityRoot, { mode: 0o700 });
        }
        testFaultApplied = true;
    };
    try {
        rawDescriptor = ensureEvidenceChildDirectory(rootDescriptor, 'raw', 'Stage D RAW root');
        receiptDescriptor = ensureEvidenceChildDirectory(rootDescriptor, 'receipts', 'Stage D receipt root');
        failureDiagnosticDescriptor = ensureEvidenceChildDirectory(rootDescriptor, 'failure-diagnostics', 'Stage D failure diagnostic root');
        const persistor = {
            schema_version: 'footballprediction-stage-d-evidence-persistence/v1',
            root,
            root_identity: rootDescriptor.identity,
            raw_identity: rawDescriptor.identity,
            receipt_identity: receiptDescriptor.identity,
            failure_diagnostic_identity: failureDiagnosticDescriptor.identity,
            persistRaw({ rawText } = {}) {
                if (typeof rawText !== 'string') fail('RAW_PERSISTENCE_FAILED', 'rawText is required');
                applyTestFault('RAW_PERSISTENCE_FAILURE');
                applyTestFault('RAW_ROOT_SWAP');
                const rawSha256 = sha256Text(rawText);
                const name = `${rawSha256}.json`;
                return withEvidenceDirectories(this, ({ rawDescriptor: currentRaw }) => {
                    const target = scopedPath(currentRaw.fd, name);
                    try {
                        const existing = readRegularFileBytes(target, 'Stage D RAW');
                        if (existing.bytes !== rawText) fail('RAW_HASH_COLLISION', 'Stage D RAW hash collision');
                    } catch (error) {
                        if (error?.code !== 'ENOENT') throw error;
                        writeExclusiveBytes(target, rawText, 'Stage D RAW', { directoryFd: currentRaw.fd, mode: 0o400 });
                    }
                    return Object.freeze({ raw_sha256: rawSha256, raw_evidence_reference: `raw/${name}` });
                });
            },
            persistReceipt({ receipt } = {}) {
                let validated;
                try {
                    validated = createCaptureReceipt(receipt);
                } catch (error) {
                    fail('RECEIPT_PERSISTENCE_FAILED', error.message);
                }
                applyTestFault('AUTHORITY_ROOT_SWAP_BEFORE_RECEIPT');
                const name = `${validated.capture_id}.json`;
                const bytes = `${stableStringify(validated)}\n`;
                return withEvidenceDirectories(this, ({ receiptDescriptor: currentReceipts }) => {
                    const target = scopedPath(currentReceipts.fd, name);
                    try {
                        const existing = readRegularFileBytes(target, 'Stage D receipt');
                        if (existing.bytes !== bytes) fail('RECEIPT_CONFLICT', 'Stage D receipt already exists with different content');
                    } catch (error) {
                        if (error?.code !== 'ENOENT') throw error;
                        writeExclusiveBytes(target, bytes, 'Stage D receipt', { directoryFd: currentReceipts.fd, mode: 0o400 });
                    }
                    const stableReceipt = readRegularFileBytes(target, 'Stage D receipt');
                    const receiptEvidence = loadVerifiedCaptureReceipt({ receiptPath: target, receiptBytes: stableReceipt.bytes, expectedIdentity: stableReceipt.stat });
                    return Object.freeze({
                        receipt: validated,
                        receipt_sha256: receiptEvidence.receipt_sha256,
                        receipt_evidence_reference: `receipts/${name}`,
                        receipt_evidence: receiptEvidence,
                    });
                });
            },
            persistFailureDiagnostic({ runId, requestId, httpStatus, responseReceivedAt, headers = {}, rawText = '', transportProvenance = null } = {}) {
                assertToken(runId, 'failure diagnostic runId');
                assertToken(requestId, 'failure diagnostic requestId');
                if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) fail('FAILURE_DIAGNOSTIC_INVALID', 'failure diagnostic HTTP status is invalid');
                assertUtc(responseReceivedAt, 'failure diagnostic responseReceivedAt');
                if (transportProvenance !== null) assertExactKeys(transportProvenance, ['canonical_provider_host', 'tls_validation'], 'failure diagnostic transport provenance');
                applyTestFault('FAILURE_DIAGNOSTIC_ROOT_SWAP');
                const diagnostic = {
                    schema_version: FAILURE_DIAGNOSTIC_SCHEMA_VERSION,
                    run_id: runId,
                    request_id: requestId,
                    provider: PROVIDER,
                    terminal_classification: 'HTTP_FAILURE_AFTER_TRANSMISSION',
                    http_status: httpStatus,
                    response_received_at: responseReceivedAt,
                    safe_headers: sanitizeFailureDiagnosticHeaders(headers, redactionValues),
                    payload: boundedFailureDiagnosticPayload(rawText, redactionValues),
                    transport_provenance: transportProvenance,
                };
                const name = `${requestId}.json`;
                const bytes = canonicalBytes(diagnostic);
                return withEvidenceDirectories(this, ({ failureDiagnosticDescriptor: currentDiagnostics }) => {
                    const target = scopedPath(currentDiagnostics.fd, name);
                    try {
                        const existing = readRegularFileBytes(target, 'Stage D failure diagnostic');
                        if (existing.bytes !== bytes) fail('FAILURE_DIAGNOSTIC_CONFLICT', 'Stage D failure diagnostic already exists with different content');
                    } catch (error) {
                        if (error?.code !== 'ENOENT') throw error;
                        writeExclusiveBytes(target, bytes, 'Stage D failure diagnostic', { directoryFd: currentDiagnostics.fd, mode: 0o400 });
                    }
                    return Object.freeze({
                        failure_diagnostic_sha256: sha256Text(bytes),
                        failure_diagnostic_evidence_reference: `failure-diagnostics/${name}`,
                    });
                });
            },
            persistPostResponseFailureDiagnostic({
                runId,
                requestId,
                httpStatus,
                responseReceivedAt,
                failurePhase,
                errorCode,
                rawSha256 = null,
                rawEvidenceReference = null,
                observedQuotaHeaders = {},
                transportProvenance = null,
            } = {}) {
                assertToken(runId, 'post-response diagnostic runId');
                assertToken(requestId, 'post-response diagnostic requestId');
                if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic HTTP status is invalid');
                assertUtc(responseReceivedAt, 'post-response diagnostic responseReceivedAt');
                if (!POST_RESPONSE_FAILURE_PHASES.has(failurePhase)) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic failure phase is invalid');
                if (!POST_RESPONSE_FAILURE_CODES.has(errorCode)) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic error code is invalid');
                if (POST_RESPONSE_FAILURE_CODES_BY_PHASE.get(failurePhase) !== errorCode) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic failure phase and error code do not correspond');
                if (rawSha256 !== null && !/^[a-f0-9]{64}$/.test(rawSha256)) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic raw SHA-256 is invalid');
                if (rawEvidenceReference !== null && !/^raw\/[a-f0-9]{64}\.json$/.test(rawEvidenceReference)) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic raw evidence reference is invalid');
                if ((rawSha256 === null) !== (rawEvidenceReference === null)) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic raw evidence binding is incomplete');
                const diagnostic = {
                    schema_version: POST_RESPONSE_FAILURE_DIAGNOSTIC_SCHEMA_VERSION,
                    diagnostic_kind: 'POST_RESPONSE_PROCESSING_FAILURE',
                    run_id: runId,
                    request_id: requestId,
                    provider: PROVIDER,
                    market: CONFIGURED_MARKETS[0],
                    region: CONFIGURED_REGIONS[0],
                    terminal_state: 'POST_RESPONSE_PROCESSING_FAILURE',
                    http_status: httpStatus,
                    response_received_at: responseReceivedAt,
                    failure_phase: failurePhase,
                    error_code: errorCode,
                    safe_error_message: POST_RESPONSE_FAILURE_CODES.get(errorCode),
                    raw_sha256: rawSha256,
                    raw_evidence_reference: rawEvidenceReference,
                    safe_observed_quota_headers: safeObservedQuotaHeaders(observedQuotaHeaders),
                    transport_provenance: safePostResponseTransportProvenance(transportProvenance),
                    http_response_received: true,
                    transmission_boundary_crossed: true,
                };
                const bytes = canonicalBytes(diagnostic);
                if (Buffer.byteLength(bytes, 'utf8') > POST_RESPONSE_FAILURE_DIAGNOSTIC_MAX_BYTES) fail('POST_RESPONSE_DIAGNOSTIC_INVALID', 'post-response diagnostic exceeds the bounded size');
                const name = `${requestId}.json`;
                applyTestFault('FAILURE_DIAGNOSTIC_ROOT_SWAP');
                return withEvidenceDirectories(this, ({ failureDiagnosticDescriptor: currentDiagnostics }) => {
                    const target = scopedPath(currentDiagnostics.fd, name);
                    try {
                        const existing = readRegularFileBytes(target, 'Stage D post-response diagnostic');
                        if (existing.bytes !== bytes) fail('POST_RESPONSE_DIAGNOSTIC_CONFLICT', 'Stage D post-response diagnostic already exists with different content');
                    } catch (persistError) {
                        if (persistError?.code !== 'ENOENT') throw persistError;
                        writeExclusiveBytes(target, bytes, 'Stage D post-response diagnostic', { directoryFd: currentDiagnostics.fd, mode: 0o400 });
                    }
                    return Object.freeze({
                        post_response_diagnostic_sha256: sha256Text(bytes),
                        post_response_diagnostic_evidence_reference: `failure-diagnostics/${name}`,
                    });
                });
            },
            persistTransportFailureDiagnostic({ runId, requestId, occurredAt, error, transportProvenance = null } = {}) {
                assertToken(runId, 'transport failure diagnostic runId');
                assertToken(requestId, 'transport failure diagnostic requestId');
                assertUtc(occurredAt, 'transport failure diagnostic occurredAt');
                if (transportProvenance !== null) {
                    assertExactKeys(transportProvenance, ['network_capability', 'proxy_contract'], 'transport failure diagnostic provenance');
                    if (!['none', 'provider'].includes(transportProvenance.network_capability)) fail('FAILURE_DIAGNOSTIC_INVALID', 'transport failure diagnostic network capability is invalid');
                    if (transportProvenance.proxy_contract !== null && transportProvenance.proxy_contract !== STAGE_D_STABLE_PROXY_CONTRACT) fail('FAILURE_DIAGNOSTIC_INVALID', 'transport failure diagnostic proxy contract is invalid');
                }
                const safeErrorCode = safeTransportDiagnosticErrorCode(error, redactionValues);
                // Error.message is an untrusted reflection surface: even after
                // known-value redaction it may retain an endpoint, query
                // credential, or an unknown secret.  Keep the field useful but
                // derive it only from the closed error-code allowlist.
                const safeErrorMessage = safeErrorCode
                    ? `transport error ${safeErrorCode}`
                    : 'transport failure';
                const diagnostic = {
                    schema_version: TRANSPORT_FAILURE_DIAGNOSTIC_SCHEMA_VERSION,
                    diagnostic_kind: 'TRANSPORT_FAILURE',
                    run_id: runId,
                    request_id: requestId,
                    provider: PROVIDER,
                    market: CONFIGURED_MARKETS[0],
                    region: CONFIGURED_REGIONS[0],
                    terminal_state: 'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION',
                    occurred_at: occurredAt,
                    error_code: safeErrorCode,
                    safe_error_message: safeErrorMessage,
                    syscall: safeTransportDiagnosticSyscall(error, redactionValues),
                    failure_phase: TRANSPORT_FAILURE_PHASE,
                    transport_provenance: transportProvenance,
                    transmission_boundary_crossed: true,
                    http_response_received: false,
                };
                const bytes = canonicalBytes(diagnostic);
                if (Buffer.byteLength(bytes, 'utf8') > TRANSPORT_FAILURE_DIAGNOSTIC_MAX_BYTES) fail('FAILURE_DIAGNOSTIC_INVALID', 'transport failure diagnostic exceeds the bounded size');
                const name = `${requestId}.json`;
                applyTestFault('FAILURE_DIAGNOSTIC_ROOT_SWAP');
                return withEvidenceDirectories(this, ({ failureDiagnosticDescriptor: currentDiagnostics }) => {
                    const target = scopedPath(currentDiagnostics.fd, name);
                    try {
                        const existing = readRegularFileBytes(target, 'Stage D transport failure diagnostic');
                        if (existing.bytes !== bytes) fail('FAILURE_DIAGNOSTIC_CONFLICT', 'Stage D transport failure diagnostic already exists with different content');
                    } catch (persistError) {
                        if (persistError?.code !== 'ENOENT') throw persistError;
                        writeExclusiveBytes(target, bytes, 'Stage D transport failure diagnostic', { directoryFd: currentDiagnostics.fd, mode: 0o400 });
                    }
                    return Object.freeze({
                        failure_diagnostic_sha256: sha256Text(bytes),
                        failure_diagnostic_evidence_reference: `failure-diagnostics/${name}`,
                    });
                });
            },
        };
        Object.freeze(persistor);
        approvedPersistors.add(persistor);
        return persistor;
    } finally {
        closeDirectoryDescriptor(failureDiagnosticDescriptor);
        closeDirectoryDescriptor(receiptDescriptor);
        closeDirectoryDescriptor(rawDescriptor);
        closeDirectoryDescriptor(rootDescriptor);
    }
}

function assertTransportCallToken(token) {
    if (token !== STAGE_D_TRANSPORT_CALL_TOKEN) fail('TRANSPORT_CALL_FORBIDDEN', 'transport may only be called by the Stage D adapter');
}

function createStageDFakeTransport({ response = null, error = null, transmissionClock = null } = {}) {
    if (process.env.NODE_ENV !== 'test') fail('INVALID_TRANSPORT', 'fake transport is test-only');
    if ((response === null) === (error === null)) fail('INVALID_TRANSPORT', 'fake transport requires exactly one static response or error');
    if (transmissionClock !== null && typeof transmissionClock !== 'function') fail('INVALID_TRANSPORT', 'fake transport transmissionClock must be callable');
    if (response !== null) {
        if (typeof response !== 'string') fail('INVALID_CONTRACT', 'fake transport response must be a serialized JSON fixture');
        let parsed;
        try { parsed = JSON.parse(response); } catch (error) { fail('INVALID_CONTRACT', `fake transport response JSON is invalid: ${error.message}`); }
        assertPlainObject(parsed, 'fake transport response');
        response = Object.freeze(clonePlainData(parsed, 'fake transport response'));
    }
    if (error !== null && !(error instanceof Error)) fail('INVALID_TRANSPORT', 'fake transport error must be an Error');
    let callCount = 0;
    const transport = {
        schema_version: 'footballprediction-stage-d-transport/v1',
        provider: PROVIDER,
        market_scope: MARKET_SCOPE,
        network_capability: 'none',
        async send(request, token) {
            assertTransportCallToken(token);
            if (transmissionClock !== null) {
                const authorizationWindow = request?.[CONTROLLED_AUTHORIZATION_WINDOW];
                if (authorizationWindow === undefined) fail('STAGE_D_CONTROL_BOUNDARY_INVALID', 'fake transport transmission guard requires a controlled authorization window');
                assertPlainObject(authorizationWindow, 'controlled authorization window');
                assertExactKeys(authorizationWindow, ['issuedAt', 'expiresAt'], 'controlled authorization window');
                assertControlledAuthorizationWindow({
                    issuedAt: authorizationWindow.issuedAt,
                    expiresAt: authorizationWindow.expiresAt,
                    now: transmissionClock(),
                });
            }
            callCount += 1;
            if (error !== null) throw error;
            return Object.freeze({
                ...response,
                request_started_at: response.request_started_at || request.transmission_started_at,
                capture_id: response.capture_id || request.request_id,
            });
        },
    };
    Object.defineProperty(transport, 'call_count', { enumerable: true, get: () => callCount });
    Object.freeze(transport);
    approvedTransports.add(transport);
    return transport;
}

function sanitizeProviderHeaders(headers = {}) {
    const allowed = PROVIDER_QUOTA_HEADER_PATTERN;
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
    let names;
    try {
        names = Object.getOwnPropertyNames(headers);
    } catch {
        return {};
    }
    const sanitized = {};
    for (const name of names) {
        if (!allowed.test(name)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(headers, name);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) continue;
        const value = descriptor.value;
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        const normalized = String(value).trim();
        if (normalized.length > 128 || normalized.includes('\n') || normalized.includes('\r')) continue;
        sanitized[name.toLowerCase()] = normalized;
    }
    return sanitized;
}

function createStageDOddsApiTransport({ apiKey = process.env.THE_ODDS_API_KEY, timeoutMs = 15000, endpoint = null } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) fail('INVALID_TRANSPORT', 'provider transport timeout must be positive');
    // The governed binder resolves the endpoint once and binds the same value into both
    // this transport and the protocol preflight, so the endpoint that was proven is the
    // endpoint that is used.  `endpoint` stays optional and, when absent, is resolved
    // lazily and never defaulted, which keeps construction possible without
    // THE_ODDS_API_PROXY_URL: the governed ordering gate is the preflight -- which runs
    // before the one-shot authorization is consumed -- not an incidental build failure.
    const transport = {
        schema_version: 'footballprediction-stage-d-transport/v1',
        provider: PROVIDER,
        market_scope: MARKET_SCOPE,
        network_capability: 'provider',
        explicit_binding: 'the-odds-api-stage-d-controlled-adapter/v1',
        proxy_contract: STAGE_D_STABLE_PROXY_CONTRACT,
        preflight() {
            if (typeof apiKey !== 'string' || !apiKey.trim()) fail('CREDENTIAL_INVALID', 'The Odds API credential is unavailable');
        },
        send(request, token) {
            assertTransportCallToken(token);
            transport.preflight();
            const url = new URL('https://api.the-odds-api.com/v4/sports/soccer_epl/odds');
            url.search = new URLSearchParams({ apiKey, regions: CONFIGURED_REGIONS.join(','), markets: CONFIGURED_MARKETS.join(','), oddsFormat: 'decimal' }).toString();
            const requestStartedAt = request.transmission_started_at;
            // Exactly one dedicated, project-controlled, stable HTTP CONNECT endpoint.
            // The rotating harvesting pool, a workstation proxy and a direct connection
            // are all forbidden fallbacks, so an absent or invalid endpoint aborts here,
            // before any request object is constructed.  HttpsProxyAgent performs the
            // HTTP CONNECT for both http:// and https:// proxy URLs.
            const resolvedEndpoint = endpoint || resolveStageDStableProxyEndpoint();
            let agent;
            try {
                agent = new HttpsProxyAgent(buildStageDProxyAgentUrl(resolvedEndpoint), { keepAlive: false, timeout: timeoutMs });
            } catch (error) {
                // Never propagate the agent library's own error: it embeds the
                // credential-bearing proxy URL in its message.
                fail('PROXY_AGENT_CONSTRUCTION_FAILED', `the Stage D proxy agent could not be constructed for ${resolvedEndpoint.redacted ?? 'the configured endpoint'}`);
            }
            const authorizationWindow = request?.[CONTROLLED_AUTHORIZATION_WINDOW];
            if (authorizationWindow === undefined) {
                fail('STAGE_D_CONTROL_BOUNDARY_INVALID', 'provider transport requires a controlled authorization window');
            }
            assertPlainObject(authorizationWindow, 'controlled authorization window');
            assertExactKeys(authorizationWindow, ['issuedAt', 'expiresAt'], 'controlled authorization window');
            assertControlledAuthorizationWindow({
                issuedAt: authorizationWindow.issuedAt,
                expiresAt: authorizationWindow.expiresAt,
                now: systemClock(),
            });
            return new Promise((resolve, reject) => {
                const req = https.request({
                    protocol: 'https:',
                    hostname: 'api.the-odds-api.com',
                    port: 443,
                    method: 'GET',
                    path: `${url.pathname}${url.search}`,
                    headers: { 'User-Agent': 'FootballPrediction-stage-d-adapter/1.0' },
                    rejectUnauthorized: true,
                    agent,
                }, response => {
                    const chunks = [];
                    response.on('data', chunk => chunks.push(Buffer.from(chunk)));
                    response.on('end', () => {
                        resolve({
                            raw_text: Buffer.concat(chunks).toString('utf8'),
                            http_status: response.statusCode,
                            request_started_at: requestStartedAt,
                            response_received_at: new Date().toISOString(),
                            provider_quota: sanitizeProviderHeaders(response.headers),
                            failure_diagnostic_headers: response.headers,
                            transport_provenance: Object.freeze({
                                canonical_provider_host: 'api.the-odds-api.com',
                                tls_validation: 'REJECT_UNAUTHORIZED',
                            }),
                            capture_id: request.request_id,
                        });
                    });
                    response.on('error', reject);
                });
                req.setTimeout(timeoutMs, () => req.destroy(new Error('The Odds API request timed out')));
                req.on('error', reject);
                req.end();
            });
        },
    };
    Object.freeze(transport);
    approvedTransports.add(transport);
    return transport;
}

function createReviewedCandidateBuilder(build) {
    if (typeof build !== 'function') fail('INVALID_CANDIDATE_BUILDER', 'candidate builder function is required');
    const builder = Object.freeze({
        schema_version: 'footballprediction-stage-d-candidate-builder/v1',
        build(input) { return build(Object.freeze({ ...input })); },
    });
    approvedCandidateBuilders.add(builder);
    return builder;
}

function createStageDCandidateBuilder({ errorCode = 'CANDIDATE_BUILDER_NOT_CONFIGURED', errorMessage = 'test candidate builder was invoked unexpectedly' } = {}) {
    if (process.env.NODE_ENV !== 'test') fail('INVALID_CANDIDATE_BUILDER', 'generic candidate builders are test-only');
    if (typeof errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/.test(errorCode) || typeof errorMessage !== 'string' || !errorMessage.trim()) {
        fail('INVALID_CANDIDATE_BUILDER', 'test candidate builder failure descriptor is invalid');
    }
    const builder = Object.freeze({
        schema_version: 'footballprediction-stage-d-candidate-builder/v1',
        build() { fail(errorCode, errorMessage); },
    });
    approvedCandidateBuilders.add(builder);
    return builder;
}

function createStageDProspectiveCandidateBuilder({ universe, projectionVersion = '1', supportedMarketKeys = ['h2h'], ignoreUnrequestedH2hLay = false, authorizedSupersessions = [] } = {}) {
    if (!universe || typeof universe !== 'object') fail('INVALID_CANDIDATE_BUILDER', 'verified fixture universe is required');
    return createReviewedCandidateBuilder(({ authoritySnapshot, evidence }) => buildProspectiveMarketEvidenceTransaction({
        authoritySnapshot,
        universe,
        oddsRawText: evidence.raw_text,
        captureReceipt: evidence.receipt_evidence,
        projectionVersion,
        supportedMarketKeys,
        ignoreUnrequestedH2hLay,
        authorizedSupersessions,
    }));
}

function createStageDFakePublisher({ mode = 'RETURN', status = 'FAKE_NOT_CALLED', errorCode = 'FAKE_PUBLISH_FAILURE', errorMessage = 'test publisher failure', authorityRoot, allocationArtifactPath } = {}) {
    if (process.env.NODE_ENV !== 'test') fail('INVALID_PUBLISHER', 'fake publisher is test-only');
    if (!['RETURN', 'ERROR'].includes(mode) || typeof status !== 'string' || !status.trim() || typeof errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/.test(errorCode) || typeof errorMessage !== 'string' || !errorMessage.trim()) {
        fail('INVALID_PUBLISHER', 'fake publisher behavior descriptor is invalid');
    }
    if (typeof authorityRoot !== 'string' || typeof allocationArtifactPath !== 'string') fail('INVALID_PUBLISHER', 'fake publisher roots are required');
    const resolvedAuthorityRoot = path.resolve(authorityRoot);
    let callCount = 0;
    const publisher = Object.freeze({
        schema_version: 'footballprediction-stage-d-publisher/v1',
        binding: 'fake-transaction-v1-test-publisher',
        authority_root: resolvedAuthorityRoot,
        authority_root_identity: trustedDirectoryIdentity(resolvedAuthorityRoot, 'fake publisher authority root'),
        allocation_artifact_path: path.resolve(allocationArtifactPath),
        get call_count() { return callCount; },
        async publish() {
            callCount += 1;
            if (mode === 'ERROR') fail(errorCode, errorMessage);
            return Object.freeze({ status });
        },
    });
    approvedPublishers.add(publisher);
    return publisher;
}

function createStageDTransactionPublisher({ storeRoot, allocationArtifactPath } = {}) {
    if (typeof storeRoot !== 'string' || typeof allocationArtifactPath !== 'string') fail('INVALID_PUBLISHER', 'transaction-v1 publisher roots are required');
    const resolvedStoreRoot = path.resolve(storeRoot);
    const authorityDescriptor = openTrustedDirectoryDescriptor(resolvedStoreRoot, 'transaction authority root');
    let stagingDescriptor;
    let committedDescriptor;
    try {
        stagingDescriptor = openChildDirectoryDescriptor(authorityDescriptor.fd, '.staging', 'transaction staging directory');
        committedDescriptor = openChildDirectoryDescriptor(authorityDescriptor.fd, 'committed', 'transaction committed directory');
    } finally {
        closeDirectoryDescriptor(committedDescriptor);
        closeDirectoryDescriptor(stagingDescriptor);
        closeDirectoryDescriptor(authorityDescriptor);
    }
    const publisher = {
        schema_version: 'footballprediction-stage-d-publisher/v1',
        binding: 'transaction-v1-atomic-publisher',
        authority_root: resolvedStoreRoot,
        authority_root_identity: authorityDescriptor.identity,
        staging_identity: stagingDescriptor.identity,
        committed_identity: committedDescriptor.identity,
        allocation_artifact_path: path.resolve(allocationArtifactPath),
        publish(candidate) {
            if (!isVerifiedProspectiveTransactionCandidate(candidate)) fail('UNVERIFIED_CANDIDATE', 'verified transaction-v1 candidate is required');
            const rootDescriptor = openTrustedDirectoryDescriptor(resolvedStoreRoot, 'transaction authority root', publisher.authority_root_identity);
            const pinnedRoot = directoryFdPath(rootDescriptor.fd);
            try {
                // The transaction-v1 publisher receives a pinned descriptor
                // path for every read, lock, stage write, rename and reopen.
                // It never re-resolves the mutable authority path during the
                // publication window.
                const result = publishProspectiveMarketEvidenceTransaction({
                    storeRoot: pinnedRoot,
                    allocationArtifactPath,
                    candidate,
                    expectedStagingIdentity: publisher.staging_identity,
                    expectedCommittedIdentity: publisher.committed_identity,
                });
                const afterIdentity = trustedDirectoryIdentity(resolvedStoreRoot, 'transaction authority root');
                if (!sameDirectoryIdentity(afterIdentity, publisher.authority_root_identity)) fail('DIRECTORY_IDENTITY_CHANGED', 'transaction authority root identity changed after publication');
                const afterCommittedIdentity = trustedDirectoryIdentity(path.join(resolvedStoreRoot, 'committed'), 'transaction committed directory');
                if (!sameDirectoryIdentity(afterCommittedIdentity, publisher.committed_identity)) fail('DIRECTORY_IDENTITY_CHANGED', 'transaction committed directory identity changed after publication');
                const fresh = openMarketEvidenceAuthoritySnapshot({ storeRoot: pinnedRoot, allocationArtifactPath, expectedRootIdentity: publisher.authority_root_identity, expectedCommittedIdentity: publisher.committed_identity });
                if (!isVerifiedMarketEvidenceAuthoritySnapshot(fresh) || fresh.head_transaction_id !== result.transaction_id || fresh.state_hash !== candidate.post_state_hash) {
                    fail('AUTHORITY_REOPEN_FAILED', 'published transaction did not reopen as the expected authority head');
                }
                // Do not report success based solely on a check performed
                // before the final reopen: the public generation must still
                // be the one captured by this publisher session.
                const finalIdentity = trustedDirectoryIdentity(resolvedStoreRoot, 'transaction authority root');
                if (!sameDirectoryIdentity(finalIdentity, publisher.authority_root_identity)) fail('DIRECTORY_IDENTITY_CHANGED', 'transaction authority root identity changed before publication result');
                return Object.freeze({ ...result, fresh_authority_snapshot: fresh });
            } finally {
                closeDirectoryDescriptor(rootDescriptor);
            }
        },
    };
    Object.freeze(publisher);
    approvedPublishers.add(publisher);
    return publisher;
}

function assertControlledAuthorizationWindow({ issuedAt, expiresAt, now } = {}) {
    assertUtc(issuedAt, 'controlled authorization issued_at');
    assertUtc(expiresAt, 'controlled authorization expires_at');
    assertUtc(now, 'controlled authorization transmission validation time');
    const issuedAtMs = Date.parse(issuedAt);
    const expiresAtMs = Date.parse(expiresAt);
    const nowMs = Date.parse(now);
    if (expiresAtMs <= issuedAtMs || expiresAtMs - issuedAtMs > CONTROLLED_AUTHORIZATION_MAX_LIFETIME_MS) fail('INVALID_AUTHORIZATION', 'authorization lifetime is invalid or unbounded');
    if (nowMs < issuedAtMs || nowMs >= expiresAtMs) fail('STAGE_D_AUTHORIZATION_EXPIRED', 'controlled authorization is not currently valid at the provider transmission boundary');
}

function systemClock() {
    return new Date().toISOString();
}

function abandonStageDRunLock(token) {
    if (!activeLockTokens.has(token)) return;
    activeLockTokens.delete(token);
    fs.closeSync(token.directory_fd);
    fs.closeSync(token.parent_directory_fd);
    fs.closeSync(token.ancestor_directory_fd);
    fs.closeSync(token.trust_directory_fd);
}

function createStageDProductionRuntimeAuthorization() {
    // This function is intentionally private.  The caller receives only the
    // cycle result; the Symbol never crosses the binder boundary.
    return STAGE_D_RUNTIME_AUTHORIZATION;
}

// The sole production component assembly path.  It is deliberately independent of
// authorization consumption so configuration can be tested without opening a socket.
// The HMAC capability remains opaque; evidence receives only transient strings it can
// match for redaction before any diagnostic is persisted.
function createStageDProductionComponents({ evidenceRoot, authorityRoot, allocationArtifactPath, fixtureUniverse, env = process.env } = {}) {
    if (typeof evidenceRoot !== 'string' || !evidenceRoot.trim() || typeof authorityRoot !== 'string' || !authorityRoot.trim() || typeof allocationArtifactPath !== 'string' || !allocationArtifactPath.trim()) {
        fail('STAGE_D_INPUT_INVALID', 'production evidenceRoot, authorityRoot and allocationArtifactPath are required');
    }
    if (!fixtureUniverse || typeof fixtureUniverse !== 'object') fail('STAGE_D_INPUT_INVALID', 'production fixture universe is required');
    const proxyEndpoint = resolveStageDStableProxyEndpoint(env);
    const proxyPreflightTarget = resolveStageDPreflightTarget(env, { proxyEndpoint });
    const proxyPreflightSecret = resolveStageDPreflightSecret(env);
    const configuredPreflightSecret = env.STAGE_D_PROXY_PREFLIGHT_SHARED_SECRET;
    const diagnosticRedactionValues = [
        env.THE_ODDS_API_KEY,
        env.THE_ODDS_API_PROXY_URL,
        configuredPreflightSecret,
        typeof configuredPreflightSecret === 'string' ? configuredPreflightSecret.trim() : null,
    ].filter(value => typeof value === 'string');
    return Object.freeze({
        transport: createStageDOddsApiTransport({ apiKey: env.THE_ODDS_API_KEY, endpoint: proxyEndpoint }),
        evidencePersistence: createStageDEvidencePersistence({ evidenceRoot, redactionValues: diagnosticRedactionValues }),
        candidateBuilder: createStageDProspectiveCandidateBuilder({ universe: fixtureUniverse, supportedMarketKeys: CONFIGURED_MARKETS, ignoreUnrequestedH2hLay: true }),
        transactionPublisher: createStageDTransactionPublisher({ storeRoot: authorityRoot, allocationArtifactPath }),
        proxyPreflight: createStageDHttpConnectProxyPreflight({ endpoint: proxyEndpoint, target: proxyPreflightTarget, secret: proxyPreflightSecret }),
    });
}

function assertDeploymentRecordAbsent(trustDirectoryFd, name, code, detail) {
    try {
        fs.lstatSync(scopedPath(trustDirectoryFd, name));
    } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
    }
    fail(code, detail);
}

function assertForwardDeploymentUnused(trustDirectoryFd) {
    assertDeploymentRecordAbsent(trustDirectoryFd, FORWARD_DEPLOYMENT_FENCE,
        'STAGE_D_FORWARD_ALREADY_ACTIVE', 'this deployment already has a forward accounting activation fence');
    assertDeploymentRecordAbsent(trustDirectoryFd, CONTINUATION_FENCE,
        'STAGE_D_FORWARD_ALREADY_ACTIVE', 'this deployment retains a spent forward continuation fence');
    assertNextPeriodUnused(trustDirectoryFd);
}

function validateHistoricalConsumptionMarker(marker, filename) {
    const version = marker?.schema_version;
    const legacy = version === 'footballprediction-stage-d-controlled-initialization-consumption/v1';
    if ((!legacy && version !== 'footballprediction-stage-d-controlled-initialization-consumption/v2') ||
        typeof marker.authorization_id !== 'string' ||
        !/^sda_[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(marker.authorization_id) ||
        filename !== controlledAuthorizationMarkerName(marker)) {
        fail('STAGE_D_FORWARD_CONSUMPTION_INVENTORY_INVALID', 'a prior deployment consumption marker is malformed');
    }
    const label = 'Stage D controlled consumption record';
    assertExactKeys(marker, [
        'schema_version', 'authorization_id', 'authorization_sha256', 'scope_sha256',
        'mission', 'provider', 'market', 'region', 'max_provider_requests',
        'expected_request_cost_credits', 'accounting_epoch_id', 'authority_pre_head',
        'run_id', 'request_id', 'consumed_at', ...(legacy ? [] : ['quota_adjudication_sha256']),
    ], label);
    const requiredScope = {
        mission: CONTROLLED_AUTHORIZATION_MISSION,
        provider: PROVIDER,
        market: CONFIGURED_MARKETS[0],
        region: CONFIGURED_REGIONS[0],
        max_provider_requests: MAX_PROVIDER_REQUESTS_PER_CYCLE,
        expected_request_cost_credits: EXPECTED_REQUEST_COST_CREDITS,
    };
    if (Object.entries(requiredScope).some(([key, expected]) => marker[key] !== expected) ||
        typeof marker.authority_pre_head !== 'string' || !/^tx_[a-f0-9]{64}$/.test(marker.authority_pre_head)) {
        fail('STAGE_D_FORWARD_CONSUMPTION_INVENTORY_INVALID', 'a prior deployment consumption marker has invalid scope');
    }
    assertSha256(marker.authorization_sha256, `${label}.authorization_sha256`);
    assertSha256(marker.scope_sha256, `${label}.scope_sha256`);
    // v1 没有裁定字段。v2 必须携带该字段，无额度分歧时由写入端记录 null。
    if (!legacy && marker.quota_adjudication_sha256 !== null) {
        assertSha256(marker.quota_adjudication_sha256, `${label}.quota_adjudication_sha256`);
    }
    for (const field of ['accounting_epoch_id', 'run_id', 'request_id']) {
        assertToken(marker[field], `${label}.${field}`);
    }
    assertUtc(marker.consumed_at, `${label}.consumed_at`);
}

function assertForwardConsumptionInventory(trustDirectoryFd, expectedSha256, continuation = null) {
    const files = fs.readdirSync(directoryFdPath(trustDirectoryFd))
        .filter(name => name.startsWith(CONTROLLED_AUTHORIZATION_CONSUMPTION_FILE_PREFIX)).sort();
    const entries = files.map(name => {
        const { bytes } = readRegularFileBytes(scopedPath(trustDirectoryFd, name), 'Stage D controlled consumption record');
        const marker = parseCanonicalJsonBytes(bytes, 'Stage D controlled consumption record');
        validateHistoricalConsumptionMarker(marker, name);
        if (continuation && (marker.run_id === continuation.run_id || marker.request_id === continuation.request_id)) {
            fail('STAGE_D_CONTINUATION_ID_REPLAY', 'a consumed deployment record already used the run or request ID');
        }
        return { filename: name, sha256: sha256Text(bytes) };
    });
    if (sha256Text(stableStringify(entries)) !== expectedSha256) {
        fail('STAGE_D_FORWARD_CONSUMPTION_INVENTORY_CHANGED', 'deployment consumption inventory changed after opening evidence was sealed');
    }
}

function assertContinuationUnused(trustFd) {
    assertDeploymentRecordAbsent(trustFd, CONTINUATION_FENCE,
        'STAGE_D_CONTINUATION_ALREADY_SPENT', 'the deployment has already spent its second capture opportunity');
    assertNextPeriodUnused(trustFd);
}

function assertNextPeriodUnused(trustFd) {
    assertDeploymentRecordAbsent(trustFd, NEXT_PERIOD_FENCE,
        'STAGE_D_NEXT_PERIOD_ALREADY_SPENT', 'the deployment has already spent its next-period capture opportunity');
}

function readBoundContinuationRecord(trustFd, name, digest) {
    const { bytes } = readRegularFileBytes(scopedPath(trustFd, name), 'Stage D continuation record', { encoding: null });
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== digest) {
        fail('STAGE_D_CONTINUATION_BINDING_MISMATCH', 'a frozen continuation original changed');
    }
    return parseCanonicalJsonBytes(bytes.toString('utf8'), 'Stage D continuation record');
}

function validateContinuationOriginals({ trustFd, authorization, opening, ledger }) {
    const { continuation, forward_accounting: binding } = authorization;
    const activation = readBoundContinuationRecord(trustFd, FORWARD_DEPLOYMENT_FENCE, continuation.activation_sha256);
    const markerName = controlledAuthorizationMarkerName({ authorization_id: continuation.first_authorization_id });
    const first = readBoundContinuationRecord(trustFd, markerName, continuation.first_consumption_sha256);
    validateHistoricalConsumptionMarker(first, markerName);
    const expected = {
        schema_version: FORWARD_ACTIVATION_SCHEMA_VERSION,
        authorization_sha256: first.authorization_sha256,
        opening_sha256: binding.opening_sha256,
        checkpoint_sha256: activation.checkpoint_sha256,
        account_identity_sha256: binding.account_identity_sha256,
        consumption_inventory_sha256: activation.consumption_inventory_sha256,
        accounting_epoch_id: authorization.accounting_epoch_id,
        prior_ledger_root: binding.prior_ledger_root,
        ledger_root: binding.ledger_root,
        run_id: opening.run_id,
        request_id: opening.request_id,
        activated_at: first.consumed_at,
    };
    assertSha256(activation.checkpoint_sha256, 'first activation checkpoint digest');
    assertSha256(activation.consumption_inventory_sha256, 'first activation inventory digest');
    const request = ledger.requests.find(row => row.request_id === opening.request_id);
    if (stableStringify(activation) !== stableStringify(expected) ||
        first.schema_version !== 'footballprediction-stage-d-controlled-initialization-consumption/v2' ||
        first.quota_adjudication_sha256 !== null || first.accounting_epoch_id !== expected.accounting_epoch_id ||
        first.authority_pre_head !== opening.segment.head || first.run_id !== expected.run_id ||
        first.request_id !== expected.request_id || !request?.transmitted_at ||
        Date.parse(first.consumed_at) > Date.parse(request.transmitted_at)) {
        fail('STAGE_D_CONTINUATION_BINDING_MISMATCH', 'first activation and consumption do not bind the first ledger request');
    }
}

function readContinuationReceipt(evidencePersistence, reference, digest, authoritySnapshot) {
    const match = /^receipts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json)$/.exec(reference || '');
    if (!match) fail('STAGE_D_CONTINUATION_RECEIPT_REQUIRED', 'the terminal ledger must reference the first immutable receipt');
    return withEvidenceDirectories(evidencePersistence, ({ receiptDescriptor, rawDescriptor }) => {
        const receiptPath = scopedPath(receiptDescriptor.fd, match[1]);
        const observed = readRegularFileBytes(receiptPath, 'first Stage D capture receipt', { encoding: null });
        const { receipt, receipt_sha256: receiptSha } = loadVerifiedCaptureReceipt({
            receiptPath, receiptBytes: observed.bytes.toString('utf8'), expectedIdentity: observed.stat,
        });
        if (crypto.createHash('sha256').update(observed.bytes).digest('hex') !== digest) {
            fail('STAGE_D_CONTINUATION_RECEIPT_REQUIRED', 'the frozen first receipt bytes differ');
        }
        const published = authoritySnapshot.capture_bindings.some(capture =>
            capture.provider === receipt.provider && capture.capture_id === receipt.capture_id &&
            capture.receipt_sha256 === receiptSha && capture.raw_sha256 === receipt.raw_sha256);
        const rawName = `${receipt.raw_sha256}.json`;
        if (receiptSha !== digest || !published || receipt.raw_evidence_reference !== `raw/${rawName}`) {
            fail('STAGE_D_CONTINUATION_RECEIPT_REQUIRED', 'the frozen first receipt must be present in the bound transaction authority');
        }
        const raw = readRegularFileBytes(scopedPath(rawDescriptor.fd, rawName), 'first Stage D RAW', { encoding: null });
        if (crypto.createHash('sha256').update(raw.bytes).digest('hex') !== receipt.raw_sha256 || raw.bytes.length !== receipt.response_size_bytes) {
            fail('STAGE_D_CONTINUATION_RECEIPT_REQUIRED', 'the frozen first RAW bytes must match the receipt');
        }
        return receipt;
    });
}

function readSpentSamePeriodAuthorization(trustFd, authorization) {
    const binding = authorization.next_period;
    const old = readBoundContinuationRecord(trustFd, binding.previous_authorization_file, binding.previous_authorization_sha256);
    if (!isContinuation(old) || old.authorization_status !== CONTROLLED_AUTHORIZATION_STATUS ||
        old.accounting_epoch_id !== authorization.accounting_epoch_id || old.quota_adjudication_sha256 !== null) {
        fail('STAGE_D_NEXT_PERIOD_PREDECESSOR_INVALID', 'next period requires the consumed same-period v4 authorization');
    }
    const previousBinding = old.forward_accounting;
    validateForwardAuthorizationBinding(previousBinding);
    validateContinuationBinding(old.continuation);
    const currentBinding = authorization.forward_accounting;
    const generationFields = new Set(['checkpoint_file', 'checkpoint_sha256', 'consumption_inventory_sha256']);
    const originalFields = value => Object.fromEntries(Object.entries(value).filter(([key]) => !generationFields.has(key)));
    if (stableStringify(originalFields(previousBinding)) !== stableStringify(originalFields(currentBinding))) {
        fail('STAGE_D_NEXT_PERIOD_PREDECESSOR_INVALID', 'next period changed the frozen deployment or opening binding');
    }
    return old;
}

function readNextPeriodPredecessor({ trustFd, authorization, opening, ledger }) {
    const binding = authorization.next_period;
    const old = readSpentSamePeriodAuthorization(trustFd, authorization);
    const previousBinding = old.forward_accounting;
    validateContinuationOriginals({ trustFd, authorization: old, opening, ledger });
    assertToken(old.authorization_id, 'previous authorization ID');
    const markerName = controlledAuthorizationMarkerName(old);
    const marker = readBoundContinuationRecord(trustFd, markerName, binding.previous_consumption_sha256);
    validateHistoricalConsumptionMarker(marker, markerName);
    const fence = readBoundContinuationRecord(trustFd, CONTINUATION_FENCE, binding.previous_fence_sha256);
    const expectedFence = {
        schema_version: 'footballprediction-stage-d-forward-continuation-spent/v1',
        authorization_sha256: binding.previous_authorization_sha256,
        activation_sha256: old.continuation.activation_sha256,
        checkpoint_sha256: previousBinding.checkpoint_sha256,
        run_id: old.run_id, request_id: old.request_id, consumed_at: marker.consumed_at,
    };
    const request = ledger.requests.find(row => row.request_id === old.request_id);
    if (stableStringify(fence) !== stableStringify(expectedFence) ||
        marker.authorization_sha256 !== binding.previous_authorization_sha256 ||
        marker.scope_sha256 !== sha256Text(stableStringify(controlledAuthorizationScope(old))) ||
        marker.accounting_epoch_id !== old.accounting_epoch_id || marker.authority_pre_head !== old.authority_pre_head ||
        marker.run_id !== old.run_id || marker.request_id !== old.request_id || marker.quota_adjudication_sha256 !== null ||
        !request?.transmitted_at || Date.parse(marker.consumed_at) > Date.parse(request.transmitted_at)) {
        fail('STAGE_D_NEXT_PERIOD_PREDECESSOR_INVALID', 'previous v4 fence and consumption do not bind the ledger terminal request');
    }
    assertControlledAuthorizationWindow({ issuedAt: old.issued_at, expiresAt: old.expires_at, now: marker.consumed_at });
    return { old, request };
}

function validateNextPeriodRuntime({ trustFd, authorization, evidence, prior, ledger, quotaConfig, now, evidencePersistence, authoritySnapshot }) {
    const { readBoundFile, validateClosedPeriod, validateNextPeriodAccount } = require('./stageDForwardAccounting');
    assertNextPeriodUnused(trustFd);
    const binding = authorization.next_period;
    const { old, request } = readNextPeriodPredecessor({ trustFd, authorization, opening: evidence.opening, ledger });
    const oldConfig = validateQuotaConfiguration(readBoundFile(scopedPath(trustFd, binding.previous_quota_file), old.quota_config_sha256));
    const previous = {
        authorization: old,
        checkpoint: readBoundFile(scopedPath(trustFd, old.forward_accounting.checkpoint_file), old.forward_accounting.checkpoint_sha256),
        account: readBoundFile(scopedPath(trustFd, old.continuation.account_file), old.continuation.account_sha256),
    };
    const first = ledger.requests.find(row => row.request_id === evidence.opening.request_id);
    const firstReceipt = readContinuationReceipt(evidencePersistence, first?.receipt_evidence_reference, old.continuation.first_receipt_sha256, authoritySnapshot);
    const lastReceipt = readContinuationReceipt(evidencePersistence, request.receipt_evidence_reference, binding.previous_receipt_sha256, authoritySnapshot);
    validateClosedPeriod({ evidence, prior, forward: ledger, config: oldConfig, authorization, previous, firstReceipt, lastReceipt, now });
    const accountEvidence = readBoundFile(scopedPath(trustFd, binding.account_file), binding.account_sha256);
    return validateNextPeriodAccount({ evidence: accountEvidence, previousConfig: oldConfig, config: quotaConfig,
        opening: evidence.opening, authorization });
}

function validateForwardRuntime({ authorizationRecord, ledgerRoot, runLockTrustRoot, quotaConfig, ledger, now, existingTrustFd = null, priorLock = null, evidencePersistence = null, authoritySnapshot = null }) {
    // 避免在两个模块初始化时互相加载。离线入口与 binder 调用同一证据验证函数。
    const { readBoundFile, readForwardAccountingEvidence, validateForwardAccountingEvidence, validateSamePeriodContinuation } = require('./stageDForwardAccounting');
    const { authorization, trust_identity: trustIdentity } = authorizationRecord;
    const binding = authorization.forward_accounting;
    if (binding.ledger_root !== path.resolve(ledgerRoot) || binding.trust_root !== path.resolve(runLockTrustRoot) ||
        !sameDirectoryIdentity(binding.trust_identity, trustIdentity) || !sameDirectoryIdentity(binding.ledger_identity, ledger.root_identity)) {
        fail('STAGE_D_FORWARD_BINDING_MISMATCH', 'forward authorization does not match the selected ledger or deployment trust root');
    }
    const trust = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot, trustIdentity);
    try {
        const trustFd = existingTrustFd ?? trust.fd;
        const continuing = needsTerminalGeneration(authorization);
        if (!continuing) assertForwardDeploymentUnused(trustFd);
        assertForwardConsumptionInventory(trustFd, binding.consumption_inventory_sha256, continuing ? authorization : null);
        const prior = readRequestLedger({ ledgerRoot: binding.prior_ledger_root, expectedRootIdentity: binding.prior_ledger_identity });
        if (priorLock !== null) latestBoundRunLockGeneration(priorLock, prior, binding.prior_ledger_root);
        const evidence = readForwardAccountingEvidence({
            openingPath: scopedPath(trustFd, binding.opening_file), openingSha256: binding.opening_sha256,
            accountPath: scopedPath(trustFd, binding.account_file), historyPath: scopedPath(trustFd, binding.history_file),
            checkpointPath: scopedPath(trustFd, binding.checkpoint_file), checkpointSha256: binding.checkpoint_sha256,
        });
        if (isNextPeriod(authorization)) {
            return validateNextPeriodRuntime({ trustFd, authorization, evidence, prior, ledger, quotaConfig, now,
                evidencePersistence, authoritySnapshot });
        }
        if (continuing) {
            assertContinuationUnused(trustFd);
            validateContinuationOriginals({ trustFd, authorization, opening: evidence.opening, ledger });
            const { continuation } = authorization;
            const observedAccount = readBoundFile(scopedPath(trustFd, continuation.account_file), continuation.account_sha256);
            const receipt = readContinuationReceipt(evidencePersistence, ledger.requests[0]?.receipt_evidence_reference,
                continuation.first_receipt_sha256, authoritySnapshot);
            assertControlledAuthorizationWindow({ issuedAt: authorization.issued_at, expiresAt: authorization.expires_at, now });
            return validateSamePeriodContinuation({ evidence, prior, forward: ledger, config: quotaConfig,
                authorization, observedAccount, receipt, now });
        }
        validateForwardAccountingEvidence({
            evidence, prior, forward: ledger, config: quotaConfig, now,
            openingSha256: binding.opening_sha256, quotaConfigSha256: authorization.quota_config_sha256,
        });
        return validateFirstForwardWindow(evidence, ledger, authorization, now);
    } finally {
        closeDirectoryDescriptor(trust);
    }
}

function validateFirstForwardWindow({ opening, account }, ledger, authorization, now) {
    if (opening.segment.head !== authorization.authority_pre_head || opening.segment.state_hash !== authorization.authority_pre_state_hash) {
        fail('AUTHORIZATION_AUTHORITY_PRESTATE_MISMATCH', 'opening ledger epoch does not bind the authorized transaction pre-state');
    }
    if (ledger.entries.length !== 0 || opening.run_id !== authorization.run_id || opening.request_id !== authorization.request_id ||
        account.account_identity_sha256 !== authorization.forward_accounting.account_identity_sha256 ||
        Date.parse(authorization.issued_at) < Date.parse(opening.approved_at) ||
        Date.parse(authorization.expires_at) > Date.parse(opening.expires_at)) {
        fail('STAGE_D_FORWARD_BINDING_MISMATCH', 'forward authorization, opening account, single request or approval window do not match');
    }
    assertControlledAuthorizationWindow({ issuedAt: authorization.issued_at, expiresAt: authorization.expires_at, now });
    return { reported_used: account.used, reported_remaining: account.remaining };
}

function activateForwardDeployment({ runtime, token, runLockTrustRoot, consumedAt }) {
    const { authorizationRecord } = runtime;
    const { authorization } = authorizationRecord;
    const binding = authorization.forward_accounting;
    // The append-only deployment fence cannot be recreated by restoring either ledger.
    // Publish it before consuming the authorization; a partial write blocks both lanes.
    writeExclusiveImmutable(scopedPath(token.trust_directory_fd, FORWARD_DEPLOYMENT_FENCE), {
        schema_version: FORWARD_ACTIVATION_SCHEMA_VERSION,
        authorization_sha256: authorizationRecord.authorization_sha256,
        opening_sha256: binding.opening_sha256,
        checkpoint_sha256: binding.checkpoint_sha256,
        account_identity_sha256: binding.account_identity_sha256,
        consumption_inventory_sha256: binding.consumption_inventory_sha256,
        accounting_epoch_id: authorization.accounting_epoch_id,
        prior_ledger_root: binding.prior_ledger_root,
        ledger_root: binding.ledger_root,
        run_id: authorization.run_id,
        request_id: authorization.request_id,
        activated_at: consumedAt,
    }, 'Stage D forward deployment activation fence', { directoryFd: token.trust_directory_fd });
    return consumeStageDControlledAuthorization({ authorizationRecord, ledgerRoot: token.root, runLockTrustRoot, consumedAt });
}

function spendSamePeriodContinuation({ runtime, token, runLockTrustRoot, consumedAt }) {
    const { authorizationRecord } = runtime;
    const { authorization } = authorizationRecord;
    // 部署互斥内已重读标记是否存在。独占创建仍负责最后的原子拒绝。
    writeExclusiveImmutable(scopedPath(token.trust_directory_fd, CONTINUATION_FENCE), {
        schema_version: 'footballprediction-stage-d-forward-continuation-spent/v1',
        authorization_sha256: authorizationRecord.authorization_sha256,
        activation_sha256: authorization.continuation.activation_sha256,
        checkpoint_sha256: authorization.forward_accounting.checkpoint_sha256,
        run_id: authorization.run_id,
        request_id: authorization.request_id,
        consumed_at: consumedAt,
    }, 'Stage D second capture fence', { directoryFd: token.trust_directory_fd });
    return consumeStageDControlledAuthorization({ authorizationRecord, ledgerRoot: token.root, runLockTrustRoot, consumedAt });
}

function spendNextPeriodContinuation({ runtime, token, runLockTrustRoot, consumedAt }) {
    const { authorizationRecord } = runtime;
    const { authorization } = authorizationRecord;
    writeExclusiveImmutable(scopedPath(token.trust_directory_fd, NEXT_PERIOD_FENCE), {
        schema_version: 'footballprediction-stage-d-forward-next-period-spent/v1',
        authorization_sha256: authorizationRecord.authorization_sha256,
        previous_fence_sha256: authorization.next_period.previous_fence_sha256,
        checkpoint_sha256: authorization.forward_accounting.checkpoint_sha256,
        run_id: authorization.run_id, request_id: authorization.request_id, consumed_at: consumedAt,
    }, 'Stage D next-period capture fence', { directoryFd: token.trust_directory_fd });
    return consumeStageDControlledAuthorization({ authorizationRecord, ledgerRoot: token.root, runLockTrustRoot, consumedAt });
}

async function runWithControlledDeploymentLock({ ledgerRoot, runLockTrustRoot, authorizationRecord, startedAt }, run) {
    const trust = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot, authorizationRecord.trust_identity);
    const lockPath = scopedPath(trust.fd, CONTROLLED_DEPLOYMENT_LOCK);
    try {
        if (!needsTerminalGeneration(authorizationRecord.authorization)) assertForwardDeploymentUnused(trust.fd);
        assertDeploymentRecordAbsent(trust.fd, controlledAuthorizationMarkerName(authorizationRecord.authorization),
            'STAGE_D_AUTHORIZATION_REPLAY', 'controlled authorization has already been consumed');
        if (isContinuation(authorizationRecord.authorization)) assertContinuationUnused(trust.fd);
        if (isNextPeriod(authorizationRecord.authorization)) assertNextPeriodUnused(trust.fd);
        try {
            writeExclusiveImmutable(lockPath, {
                schema_version: 'footballprediction-stage-d-controlled-deployment-lock/v1',
                authorization_sha256: authorizationRecord.authorization_sha256,
                started_at: startedAt,
            }, 'Stage D controlled deployment lock', { directoryFd: trust.fd });
        } catch (error) {
            if (error?.code === 'EEXIST') fail('STAGE_D_CONTROLLED_DEPLOYMENT_ACTIVE_OR_STALE', 'Stage D deployment is active or requires reconciliation');
            throw error;
        }
        const lock = fs.lstatSync(lockPath);
        let outcomeKnown = true;
        try {
            return await run(() => { outcomeKnown = false; });
        } finally {
            if (outcomeKnown) {
                const observed = fs.lstatSync(lockPath);
                if (!observed.isFile() || lock.dev !== observed.dev || lock.ino !== observed.ino) {
                    fail('AMBIGUOUS_RUN_LOCK', 'Stage D deployment lock changed; manual reconciliation is required');
                }
                assertDirectoryIdentity(runLockTrustRoot, trust.identity, 'Stage D deployment trust root');
                fs.unlinkSync(lockPath);
                fsyncDirectoryFd(trust.fd);
            }
        }
    } finally {
        closeDirectoryDescriptor(trust);
    }
}

function releaseControlledLedgerLock(token, markUnknown) {
    try {
        releaseStageDRunLock(token);
    } catch (error) {
        markUnknown?.();
        throw error;
    }
}

async function runWithPriorLedgerLock(cycleOptions, quotaConfigPath) {
    const { authorizationRecord, markUnknown } = cycleOptions[CONTROLLED_DEPLOYMENT];
    const binding = authorizationRecord.authorization.forward_accounting;
    const priorLock = acquireStageDRunLock({
        operationRoot: binding.prior_ledger_root,
        runId: cycleOptions.runId,
        acquiredAt: cycleOptions.clock(),
        runLockTrustRoot: cycleOptions.runLockTrustRoot,
        expectedOperationIdentity: binding.prior_ledger_identity,
        expectedTrustIdentity: binding.trust_identity,
    });
    try {
        return await executeStageDOneCycle({ ...cycleOptions, [FORWARD_RUNTIME]: { authorizationRecord, quotaConfigPath, priorLock } });
    } finally {
        releaseControlledLedgerLock(priorLock, markUnknown);
    }
}

// eslint-disable-next-line complexity -- the binder deliberately orders validation, consumption and shared-cycle admission.
async function executeStageDControlledInitialization(options = {}) {
    assertPlainObject(options, 'Stage D controlled initialization options');
    if (Object.prototype.hasOwnProperty.call(options, 'runtimeAuthorization')) fail('STAGE_D_RUNTIME_AUTHORIZATION_INPUT_FORBIDDEN', 'runtimeAuthorization is private and cannot be supplied to the production binder');
    for (const forbiddenInput of ['quotaConfig', 'quotaConfigSha256', 'quotaAdjudication', 'quotaAdjudicationSha256', 'fixtureUniverseRawSha256']) {
        if (Object.prototype.hasOwnProperty.call(options, forbiddenInput)) fail('STAGE_D_INPUT_BINDING_FORBIDDEN', `${forbiddenInput} is bound to the governed input bytes and cannot be supplied to the production binder`);
    }
    const {
        authorizationArtifactPath,
        authorityRoot,
        allocationArtifactPath,
        ledgerRoot,
        quotaConfigPath,
        quotaAdjudicationPath,
        fixtureUniverseRawPath,
        fixtureUniverse,
        evidenceRoot,
        runLockTrustRoot,
        transport,
        evidencePersistence,
        candidateBuilder,
        transactionPublisher,
        proxyPreflight,
        clock,
    } = options;
    if (typeof authorityRoot !== 'string' || !authorityRoot.trim() || typeof allocationArtifactPath !== 'string' || !allocationArtifactPath.trim() || typeof ledgerRoot !== 'string' || !ledgerRoot.trim()) fail('STAGE_D_INPUT_INVALID', 'authorityRoot, allocationArtifactPath and ledgerRoot are required');
    if (typeof quotaConfigPath !== 'string' || !quotaConfigPath.trim() || typeof fixtureUniverseRawPath !== 'string' || !fixtureUniverseRawPath.trim()) fail('STAGE_D_INPUT_INVALID', 'quotaConfigPath and fixtureUniverseRawPath are required');
    if (process.env.NODE_ENV !== 'test' && Object.prototype.hasOwnProperty.call(options, 'clock')) fail('TRUSTED_CLOCK_REQUIRED', 'production binder clock is fixed to the system clock');
    const trustedClock = process.env.NODE_ENV === 'test' ? (clock || systemClock) : systemClock;
    if (typeof trustedClock !== 'function') fail('TRUSTED_CLOCK_REQUIRED', 'clock must be callable');
    const now = trustedClock();
    assertUtc(now, 'controlled authorization validation time');
    const authorizationRecord = readStageDControlledAuthorization({ authorizationArtifactPath, ledgerRoot, runLockTrustRoot });
    const forward = isForwardAuthorization(authorizationRecord.authorization);
    if (forward && quotaAdjudicationPath !== undefined) fail('INVALID_AUTHORIZATION', 'do not mix forward accounting with a prior quota adjudication');
    if (process.env.NODE_ENV !== 'test' && Object.prototype.hasOwnProperty.call(options, 'fixtureUniverse')) fail('STAGE_D_INPUT_BINDING_FORBIDDEN', 'production fixture universe is constructed only from the bound RAW input');
    const quotaSource = readBoundQuotaConfiguration({ quotaConfigPath, expectedSha256: authorizationRecord.authorization.quota_config_sha256, immutable: forward });
    const fixtureSource = readBoundFixtureUniverse({
        fixtureUniverseRawPath,
        allocationArtifactPath,
        expectedSha256: authorizationRecord.authorization.fixture_universe_raw_sha256,
        testUniverse: process.env.NODE_ENV === 'test' ? fixtureUniverse : null,
    });
    const authoritySnapshot = openMarketEvidenceAuthoritySnapshot({
        storeRoot: path.resolve(authorityRoot),
        allocationArtifactPath: path.resolve(allocationArtifactPath),
    });
    const ledger = readRequestLedger({ ledgerRoot: path.resolve(ledgerRoot) });
    const normalizedQuotaConfig = createStageDProductionQuotaConfiguration(quotaSource.value, { now });
    const quotaAdjudicationGitSource = authorizationRecord.authorization.quota_adjudication_sha256 === null
        ? null
        : resolveStageDGitSourceBinding();
    const quotaAdjudicationSource = authorizationRecord.authorization.quota_adjudication_sha256 === null
        ? null
        : readBoundQuotaAdjudication({
            quotaAdjudicationPath,
            ledgerRoot,
            runLockTrustRoot,
            expectedSha256: authorizationRecord.authorization.quota_adjudication_sha256,
            ledger,
            quotaConfig: normalizedQuotaConfig,
            quotaConfigSha256: quotaSource.sha256,
            expectedSourceMainSha: quotaAdjudicationGitSource.source_main_sha,
            expectedSourceMainTreeSha: quotaAdjudicationGitSource.source_main_tree_sha,
            now,
        });
    const quotaAdjudication = quotaAdjudicationSource?.value || null;
    const quotaAdjudicationPredecessor = quotaAdjudicationSource?.predecessor || null;
    const quotaAdjudicationPredecessorSha256 = quotaAdjudicationSource?.predecessorSha256 || null;
    const validatedAuthorization = validateStageDControlledAuthorization({
        authorization: authorizationRecord.authorization,
        authoritySnapshot,
        authorityRoot,
        allocationArtifactPath,
        ledger,
        quotaConfig: normalizedQuotaConfig,
        quotaConfigSha256: quotaSource.sha256,
        quotaAdjudicationSha256: quotaAdjudicationSource?.sha256 || null,
        fixtureUniverseRawSha256: fixtureSource.raw_sha256,
        now,
    });
    const boundRecord = { ...authorizationRecord, ...validatedAuthorization };
    if (needsTerminalGeneration(boundRecord.authorization)) {
        const trust = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot, boundRecord.trust_identity);
        try {
            // 代理预检前先只读筛除旧代。进入部署和账本锁后必须用新读出的账本重验。
            assertContinuationTerminalGeneration({
                root: ledger.root, root_identity: ledger.root_identity, trust_directory_fd: trust.fd,
            }, ledger);
        } finally {
            closeDirectoryDescriptor(trust);
        }
    } else if (forward) {
        validateForwardRuntime({ authorizationRecord: boundRecord, ledgerRoot, runLockTrustRoot, quotaConfig: normalizedQuotaConfig, ledger, now });
    } else {
        const trust = openTrustedRuntimeRoot(ledgerRoot, runLockTrustRoot, authorizationRecord.trust_identity);
        try {
            assertForwardDeploymentUnused(trust.fd);
        } finally {
            closeDirectoryDescriptor(trust);
        }
    }
    const componentKeys = ['transport', 'evidencePersistence', 'candidateBuilder', 'transactionPublisher', 'proxyPreflight'];
    const hasComponentOverride = componentKeys.some(key => Object.prototype.hasOwnProperty.call(options, key));
    let boundTransport;
    let boundEvidencePersistence;
    let boundCandidateBuilder;
    let boundTransactionPublisher;
    let boundProxyPreflight;
    if (process.env.NODE_ENV === 'test') {
        if (!componentKeys.every(key => Object.prototype.hasOwnProperty.call(options, key))) fail('STAGE_D_TEST_COMPONENTS_REQUIRED', 'networkless tests must supply every reviewed fake component explicitly');
        if (typeof proxyPreflight?.run !== 'function') fail('STAGE_D_TEST_COMPONENTS_REQUIRED', 'the test proxy preflight must expose run()');
        boundTransport = transport;
        boundEvidencePersistence = evidencePersistence;
        boundCandidateBuilder = candidateBuilder;
        boundTransactionPublisher = transactionPublisher;
        boundProxyPreflight = proxyPreflight;
    } else {
        if (hasComponentOverride) fail('STAGE_D_COMPONENT_OVERRIDE_FORBIDDEN', 'production binder components are fixed to reviewed factories');
        if (typeof evidenceRoot !== 'string' || !evidenceRoot.trim() || typeof runLockTrustRoot !== 'string' || !runLockTrustRoot.trim()) fail('STAGE_D_INPUT_INVALID', 'production evidenceRoot and runLockTrustRoot are required');
        const productionComponents = createStageDProductionComponents({
            evidenceRoot,
            authorityRoot,
            allocationArtifactPath,
            fixtureUniverse: fixtureSource.universe,
        });
        boundTransport = productionComponents.transport;
        boundEvidencePersistence = productionComponents.evidencePersistence;
        boundCandidateBuilder = productionComponents.candidateBuilder;
        boundTransactionPublisher = productionComponents.transactionPublisher;
        boundProxyPreflight = productionComponents.proxyPreflight;
    }
    // ORDERING INVARIANT.  The Stage D proxy contract is proven before the one-shot
    // authorization is spent: configuration resolution, then the HTTP CONNECT protocol
    // preflight, and only then consumption.  A dead, missing, non-CONNECT or
    // non-tunnelling endpoint therefore leaves AUTHORIZATION_CONSUMED=NO,
    // PROVIDER_REQUEST_ATTEMPTED=NO and QUOTA_UNITS_CHARGED_OR_ASSUMED=0.  Passing
    // requires a strict 2xx CONNECT to the configured project-controlled target AND a
    // valid HMAC-SHA-256 attestation from that target over a fresh challenge, so neither a
    // synthetic 200 that opens no tunnel nor a reflector that never dials the target can
    // pass -- and neither reaches authority.  The preflight never names the provider, so
    // it cannot contact The Odds API, resolve provider DNS or consume quota.
    const proxyPreflightResult = await boundProxyPreflight.run();
    if (proxyPreflightResult?.passed !== true) {
        fail(proxyPreflightResult?.classification || 'PROXY_PREFLIGHT_FAILED', 'Stage D stable HTTP CONNECT proxy preflight did not pass');
    }
    // The preflight is bounded by its own socket budget, not by the authorization's
    // lifetime, so the reading taken before it is stale by however long the probe ran --
    // potentially the whole probe budget.  Consuming on that reading would write the
    // immutable consumption marker for an authorization that has ALREADY expired,
    // permanently spending one-shot authority on a cycle that the transmission boundary
    // is then required to cancel: authority consumed, nothing sent.  A preflight must
    // never consume authority on a timestamp that predates the preflight.  The window is
    // re-asserted here against a fresh reading, and that SAME reading is the one written
    // into the marker, so the timestamp that authorised the consumption and the timestamp
    // recorded in it are one clock read and cannot disagree.  Anything the probe outlived
    // fails closed here, before the marker exists.
    const controlledAuthorizationWindow = Object.freeze({
        issuedAt: validatedAuthorization.authorization.issued_at,
        expiresAt: validatedAuthorization.authorization.expires_at,
    });
    const postPreflightNow = trustedClock();
    assertUtc(postPreflightNow, 'controlled authorization consumption time');
    assertControlledAuthorizationWindow({ ...controlledAuthorizationWindow, now: postPreflightNow });
    const cycleOptions = {
        authorityRoot,
        allocationArtifactPath,
        ledgerRoot,
        quotaConfig: normalizedQuotaConfig,
        quotaConfigSha256: quotaSource.sha256,
        runId: validatedAuthorization.authorization.run_id,
        requestId: validatedAuthorization.authorization.request_id,
        quotaAdjudication: quotaAdjudicationSource?.value || null,
        quotaAdjudicationSha256: quotaAdjudicationSource?.sha256 || null,
        quotaAdjudicationPredecessor: quotaAdjudicationPredecessor,
        quotaAdjudicationPredecessorSha256: quotaAdjudicationPredecessorSha256,
        expectedSourceMainSha: quotaAdjudicationGitSource?.source_main_sha || null,
        expectedSourceMainTreeSha: quotaAdjudicationGitSource?.source_main_tree_sha || null,
        runtimeAuthorization: createStageDProductionRuntimeAuthorization(),
        transport: boundTransport,
        evidencePersistence: boundEvidencePersistence,
        candidateBuilder: boundCandidateBuilder,
        transactionPublisher: boundTransactionPublisher,
        runLockTrustRoot,
        clock: trustedClock,
        // The same window object the post-preflight check just admitted, not a second
        // reading of the same two fields: the window that authorised consumption and the
        // window the transmission boundary enforces are one value.
        controlledAuthorizationWindow,
        expectedAuthorityPreState: {
            head_transaction_id: validatedAuthorization.authorization.authority_pre_head,
            state_hash: validatedAuthorization.authorization.authority_pre_state_hash,
            observation_count: validatedAuthorization.authorization.authority_pre_observation_count,
            store_sha256: validatedAuthorization.authorization.authority_pre_store_sha256,
            allocation_authority_sha256: validatedAuthorization.authorization.authority_pre_allocation_authority_sha256,
        },
    };
    const cycleResult = await runWithControlledDeploymentLock({
        ledgerRoot, runLockTrustRoot, authorizationRecord: boundRecord, startedAt: postPreflightNow,
    }, markUnknown => {
        const optionsWithDeployment = {
            ...cycleOptions,
            [CONTROLLED_DEPLOYMENT]: { authorizationRecord: boundRecord, startedAt: postPreflightNow, markUnknown },
        };
        return forward ? runWithPriorLedgerLock(optionsWithDeployment, quotaConfigPath) : executeStageDOneCycle(optionsWithDeployment);
    });
    const providerTransmissionAttempted = cycleResult.status !== 'CANCELLED_BEFORE_TRANSMISSION';
    return Object.freeze({
        ...cycleResult,
        proxy_preflight: proxyPreflightResult,
        authorization_audit: Object.freeze({
            schema_version: 'footballprediction-stage-d-controlled-initialization-audit/v1',
            authorization_id: validatedAuthorization.authorization.authorization_id,
            authorization_sha256: authorizationRecord.authorization_sha256,
            scope_sha256: validatedAuthorization.scope_sha256,
            consumed_marker: controlledAuthorizationMarkerName(validatedAuthorization.authorization),
            mission: CONTROLLED_AUTHORIZATION_MISSION,
            provider: PROVIDER,
            market: CONFIGURED_MARKETS[0],
            region: CONFIGURED_REGIONS[0],
            max_provider_requests: MAX_PROVIDER_REQUESTS_PER_CYCLE,
            expected_request_cost_credits: EXPECTED_REQUEST_COST_CREDITS,
            accounting_epoch_id: validatedAuthorization.authorization.accounting_epoch_id,
            run_id: validatedAuthorization.authorization.run_id,
            request_id: validatedAuthorization.authorization.request_id,
            provider_transmission_attempted: providerTransmissionAttempted,
            ...(forward ? {
                opening_sha256: boundRecord.authorization.forward_accounting.opening_sha256,
                checkpoint_sha256: boundRecord.authorization.forward_accounting.checkpoint_sha256,
            } : {}),
            terminal_result: cycleResult.status,
        }),
    });
}

// eslint-disable-next-line complexity -- the adapter deliberately enumerates each durable failure boundary.
async function executeStageDOneCycle({
    authorityRoot,
    allocationArtifactPath,
    ledgerRoot,
    quotaConfig,
    quotaConfigSha256 = null,
    quotaAdjudication = null,
    quotaAdjudicationSha256 = null,
    quotaAdjudicationPredecessor = null,
    quotaAdjudicationPredecessorSha256 = null,
    expectedSourceMainSha = null,
    expectedSourceMainTreeSha = null,
    runId,
    requestId,
    runtimeAuthorization = null,
    transport,
    evidencePersistence,
    candidateBuilder,
    transactionPublisher,
    runLockTrustRoot,
    clock = systemClock,
    controlledAuthorizationWindow = null,
    expectedAuthorityPreState = null,
    [FORWARD_RUNTIME]: forwardRuntime = null,
    [CONTROLLED_DEPLOYMENT]: deployment = null,
} = {}) {
    if (runtimeAuthorization !== STAGE_D_RUNTIME_AUTHORIZATION
        && !(process.env.NODE_ENV === 'test' && runtimeAuthorization === STAGE_D_TEST_RUNTIME_AUTHORIZATION)) {
        fail('STAGE_D_NOT_AUTHORIZED', 'explicit Stage D runtime authorization is required');
    }
    if (!approvedTransports.has(transport) || !approvedPersistors.has(evidencePersistence) || !approvedCandidateBuilders.has(candidateBuilder) || !approvedPublishers.has(transactionPublisher)) {
        fail('STAGE_D_CONTROL_BOUNDARY_INVALID', 'transport, persistence, candidate builder and publisher must come from reviewed factories');
    }
    if (process.env.NODE_ENV === 'test' && transport.network_capability === 'provider') {
        fail('STAGE_D_PROVIDER_DISABLED_IN_TEST', 'provider transport is disabled in test processes; use the networkless fake transport');
    }
    if (transport.network_capability === 'provider' && transactionPublisher.binding !== 'transaction-v1-atomic-publisher') {
        fail('STAGE_D_CONTROL_BOUNDARY_INVALID', 'provider transport requires the transaction-v1 atomic publisher');
    }
    if (typeof ledgerRoot !== 'string' || !ledgerRoot.trim() || typeof authorityRoot !== 'string' || !authorityRoot.trim()) fail('STAGE_D_INPUT_INVALID', 'authorityRoot and ledgerRoot are required');
    assertToken(runId, 'run_id');
    assertToken(requestId, 'request_id');
    if (typeof clock !== 'function') fail('TRUSTED_CLOCK_REQUIRED', 'clock must be callable');
    const canonicalAuthorityRoot = path.resolve(authorityRoot);
    const canonicalAllocationArtifactPath = path.resolve(allocationArtifactPath || path.join(canonicalAuthorityRoot, 'allocation.authority.json'));
    const canonicalAuthorityRootIdentity = trustedDirectoryIdentity(canonicalAuthorityRoot, 'transaction authority root');
    if (transactionPublisher.authority_root !== canonicalAuthorityRoot || transactionPublisher.allocation_artifact_path !== canonicalAllocationArtifactPath) {
        fail('STAGE_D_CONTROL_BOUNDARY_INVALID', 'publisher authority root must bind to the cycle authority root');
    }
    if (!sameDirectoryIdentity(transactionPublisher.authority_root_identity, canonicalAuthorityRootIdentity)) {
        fail('STAGE_D_CONTROL_BOUNDARY_INVALID', 'publisher authority root identity must bind to the cycle authority root');
    }
    if (transport.network_capability === 'provider') assertApprovedQuotaConfiguration(quotaConfig);
    const trustedClock = transport.network_capability === 'provider' ? systemClock : clock;
    const acquiredAt = trustedClock();
    assertUtc(acquiredAt, 'run lock acquired_at');
    const forwardBinding = forwardRuntime?.authorizationRecord.authorization.forward_accounting;
    const token = acquireStageDRunLock({
        operationRoot: ledgerRoot, runId, acquiredAt, runLockTrustRoot,
        expectedOperationIdentity: forwardBinding?.ledger_identity ?? null,
        expectedTrustIdentity: deployment?.authorizationRecord.trust_identity ?? null,
    });
    let generationBound = false;
    let reconcileRequired = false;
    let intentPersisted = false;
    let authorityDescriptor;
    let finalizationError = null;
    let cycleResult;
    let cycleError = null;
    try {
        // eslint-disable-next-line complexity -- the inner cycle intentionally enumerates each durable boundary.
        cycleResult = await (async () => {
        if (forwardRuntime === null) {
            try {
                bindStageDRunLockGeneration(token, { ledgerRoot });
                generationBound = true;
            } catch (error) {
                reconcileRequired = true;
                throw error;
            }
        }
        try {
            authorityDescriptor = openTrustedDirectoryDescriptor(canonicalAuthorityRoot, 'transaction authority root', canonicalAuthorityRootIdentity);
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        const pinnedAuthorityRoot = directoryFdPath(authorityDescriptor.fd);
        const authoritySnapshotOptions = {
            storeRoot: pinnedAuthorityRoot,
            allocationArtifactPath: canonicalAllocationArtifactPath,
            expectedRootIdentity: authorityDescriptor.identity,
            ...(transactionPublisher.committed_identity ? { expectedCommittedIdentity: transactionPublisher.committed_identity } : {}),
        };
        const authoritySnapshot = openMarketEvidenceAuthoritySnapshot({
            ...authoritySnapshotOptions,
        });
        if (!isVerifiedMarketEvidenceAuthoritySnapshot(authoritySnapshot)) fail('AUTHORITY_NOT_READY', 'canonical Stage C authority is not verified');
        if (expectedAuthorityPreState !== null) {
            assertStageDAuthorityPreState({
                authoritySnapshot,
                authorityRoot: pinnedAuthorityRoot,
                allocationArtifactPath: canonicalAllocationArtifactPath,
                expected: expectedAuthorityPreState,
            });
        }
        const lockedLedgerRootIdentity = token.root_identity;
        let ledger;
        try {
            ledger = readRequestLedger({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity });
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        if (ledger.requests.some(row => row.run_id === runId)) fail('DUPLICATE_RUN_ID', 'run_id has already been accounted and cannot be reused');
        const budgetNow = trustedClock();
        assertUtc(budgetNow, 'budget now');
        const nextPeriod = isNextPeriod(forwardRuntime?.authorizationRecord.authorization);
        const budgetDecision = nextPeriod ? null : assertRequestBudget({
            ledger,
            quotaConfig,
            quotaConfigSha256,
            quotaAdjudication,
            quotaAdjudicationSha256,
            quotaAdjudicationPredecessor,
            quotaAdjudicationPredecessorSha256,
            expectedSourceMainSha,
            expectedSourceMainTreeSha,
            runId,
            now: budgetNow,
            requestedUnits: EXPECTED_REQUEST_COST_CREDITS,
        });
        let forwardOpeningQuota = null;
        try {
            // The descriptor pins the authority read, while this path check
            // prevents a replaced public root from becoming the authority
            // that a later publication or duplicate decision would claim.
            assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        if (forwardRuntime !== null) {
            if (transport.network_capability === 'provider') transport.preflight();
            const consumedAt = trustedClock();
            assertUtc(consumedAt, 'forward authorization consumption time');
            if (Date.parse(consumedAt) < Date.parse(budgetNow)) fail('STAGE_D_FORWARD_CLOCK_REVERSED', 'clock moved backwards before consumption');
            const freshLedger = readRequestLedger({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity });
            const continuing = needsTerminalGeneration(forwardRuntime.authorizationRecord.authorization);
            if (continuing) assertContinuationTerminalGeneration(token, freshLedger);
            else latestBoundRunLockGeneration(token, freshLedger, ledgerRoot);
            readBoundQuotaConfiguration({ quotaConfigPath: forwardRuntime.quotaConfigPath, expectedSha256: quotaConfigSha256, immutable: true });
            const boundAuth = readRegularFileBytes(scopedPath(token.trust_directory_fd, path.basename(forwardRuntime.authorizationRecord.path)), 'Stage D controlled authorization');
            if (sha256Text(boundAuth.bytes) !== forwardRuntime.authorizationRecord.authorization_sha256) fail('INVALID_AUTHORIZATION', 'controlled authorization changed after initial validation');
            const freshAuthority = openMarketEvidenceAuthoritySnapshot(authoritySnapshotOptions);
            forwardOpeningQuota = validateForwardRuntime({
                authorizationRecord: forwardRuntime.authorizationRecord, ledgerRoot, runLockTrustRoot, quotaConfig,
                ledger: freshLedger, now: consumedAt, existingTrustFd: token.trust_directory_fd, priorLock: forwardRuntime.priorLock,
                evidencePersistence, authoritySnapshot: freshAuthority,
            });
            if (quotaConfig.max_requests_per_day !== null && forwardOpeningQuota.reported_used + 1 > quotaConfig.max_requests_per_day) {
                fail('REQUEST_BUDGET_DENIED', 'opening usage does not prove room within the configured daily cap');
            }
            assertStageDAuthorityPreState({
                authoritySnapshot: freshAuthority, authorityRoot: pinnedAuthorityRoot,
                allocationArtifactPath: canonicalAllocationArtifactPath, expected: expectedAuthorityPreState,
            });
            assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
            try {
                const spend = nextPeriod ? spendNextPeriodContinuation :
                    (continuing ? spendSamePeriodContinuation : activateForwardDeployment);
                spend({ runtime: forwardRuntime, token, runLockTrustRoot, consumedAt });
            } catch (error) {
                deployment.markUnknown();
                throw error;
            }
            try {
                bindStageDRunLockGeneration(token, { ledgerRoot, expectedLedgerIdentity: lockedLedgerRootIdentity });
                generationBound = true;
            } catch (error) {
                reconcileRequired = true;
                throw error;
            }
        } else if (deployment !== null) {
            // A second check under the deployment and ledger locks closes the switch race.
            assertForwardDeploymentUnused(token.trust_directory_fd);
            try {
                consumeStageDControlledAuthorization({
                    authorizationRecord: deployment.authorizationRecord, ledgerRoot, runLockTrustRoot, consumedAt: deployment.startedAt,
                });
            } catch (error) {
                if (error?.code !== 'STAGE_D_AUTHORIZATION_REPLAY') deployment.markUnknown();
                throw error;
            }
        }
        try {
            recordRequestIntent({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, runId, createdAt: budgetNow, recordedAt: budgetNow });
            intentPersisted = true;
        } catch (error) {
            // The append may have committed before a subsequent read/identity
            // check failed.  Keep the run lock unreleased until reconciliation;
            // never assume a pre-transmission intent failure was clean.
            reconcileRequired = true;
            throw error;
        }
        if (forwardRuntime === null && transport.network_capability === 'provider' && typeof transport.preflight === 'function') {
            try {
                // Credential readiness is a local check and must precede the
                // transmission boundary; missing credentials cannot consume
                // provider quota.
                transport.preflight();
            } catch (error) {
                try {
                    markRequestTerminal({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, terminalState: 'CANCELLED_BEFORE_TRANSMISSION', at: trustedClock(), errorClassification: error.code || 'CREDENTIAL_INVALID' });
                } catch (terminalError) {
                    reconcileRequired = true;
                    throw terminalError;
                }
                throw error;
            }
        }
        let transmissionStartedAt;
        if (controlledAuthorizationWindow !== null) {
            try {
                assertPlainObject(controlledAuthorizationWindow, 'controlled authorization window');
                assertExactKeys(controlledAuthorizationWindow, ['issuedAt', 'expiresAt'], 'controlled authorization window');
                const checkedAt = trustedClock();
                assertControlledAuthorizationWindow({ ...controlledAuthorizationWindow, now: checkedAt });
                if (forwardRuntime !== null) {
                    if (Date.parse(checkedAt) < Date.parse(budgetNow)) fail('STAGE_D_FORWARD_CLOCK_REVERSED', 'clock moved backwards before transmission');
                    assertDirectoryIdentity(ledgerRoot, token.root_identity, 'forward ledger root');
                    assertDirectoryIdentity(forwardRuntime.priorLock.root, forwardRuntime.priorLock.root_identity, 'prior ledger root');
                    assertDirectoryIdentity(runLockTrustRoot, token.trust_identity, 'forward deployment trust root');
                    if (needsTerminalGeneration(forwardRuntime.authorizationRecord.authorization)) {
                        // 首次校验消费授权。发送前重新读取同一已授权父状态，并核对公开路径仍指向原目录。
                        assertStageDAuthorityPreState({
                            authoritySnapshot: openMarketEvidenceAuthoritySnapshot(authoritySnapshotOptions),
                            authorityRoot: pinnedAuthorityRoot, allocationArtifactPath: canonicalAllocationArtifactPath,
                            expected: expectedAuthorityPreState,
                        });
                        assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
                    }
                    transmissionStartedAt = checkedAt;
                } else if (deployment !== null) {
                    assertForwardDeploymentUnused(token.trust_directory_fd);
                }
            } catch (error) {
                try {
                    markRequestTerminal({
                        ledgerRoot,
                        expectedRootIdentity: lockedLedgerRootIdentity,
                        requestId,
                        terminalState: 'CANCELLED_BEFORE_TRANSMISSION',
                        at: trustedClock(),
                        errorClassification: error.code || 'CONTROLLED_AUTHORIZATION_INVALID',
                    });
                } catch (terminalError) {
                    reconcileRequired = true;
                    throw terminalError;
                }
                throw error;
            }
        }
        transmissionStartedAt ??= trustedClock();
        assertUtc(transmissionStartedAt, 'transmission_started_at');
        try {
            markTransmissionStarted({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, transmittedAt: transmissionStartedAt, recordedAt: transmissionStartedAt });
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        let response;
        try {
            const transmissionRequest = {
                request_id: requestId,
                run_id: runId,
                provider: PROVIDER,
                market_scope: MARKET_SCOPE,
                transmission_started_at: transmissionStartedAt,
            };
            if (controlledAuthorizationWindow !== null) {
                Object.defineProperty(transmissionRequest, CONTROLLED_AUTHORIZATION_WINDOW, {
                    value: Object.freeze({ ...controlledAuthorizationWindow }),
                    enumerable: false,
                    writable: false,
                    configurable: false,
                });
            }
            response = await transport.send(Object.freeze(transmissionRequest), STAGE_D_TRANSPORT_CALL_TOKEN);
        } catch (error) {
            const terminalAt = trustedClock();
            try {
                markRequestTerminal({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, terminalState: 'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION', at: terminalAt, errorClassification: 'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION' });
            } catch (terminalError) {
                reconcileRequired = true;
                throw terminalError;
            }
            try {
                evidencePersistence.persistTransportFailureDiagnostic({
                    runId,
                    requestId,
                    occurredAt: terminalAt,
                    error,
                    transportProvenance: reviewedTransportFailureProvenance(transport),
                });
            } catch {
                // The consumed terminal ledger fact is already durable.  A
                // diagnostic write failure must remain a safe terminal error;
                // it must never turn this spent request back into a retryable
                // request or expose the original Error/cause in a new message.
                fail('TRANSPORT_FAILURE_DIAGNOSTIC_PERSISTENCE_FAILED', 'post-boundary transport failure diagnostic persistence failed after durable terminal accounting');
            }
            throw error;
        }
        const terminalizePostBoundaryFailure = error => {
            try {
                markRequestTerminal({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, terminalState: 'TRANSPORT_FAILURE_AFTER_POSSIBLE_TRANSMISSION', at: trustedClock(), errorClassification: error.code || 'POST_TRANSMISSION_FAILURE' });
            } catch (terminalError) {
                reconcileRequired = true;
                throw terminalError;
            }
            throw error;
        };
        let responseAt;
        let responseTimeError = null;
        try {
            assertPlainObject(response, 'provider transport response');
            if (!Number.isInteger(response.http_status) || response.http_status < 100 || response.http_status > 599) fail('TRANSPORT_RESPONSE_INVALID', 'provider HTTP status is invalid');
            if (forwardRuntime === null) {
                responseAt = response.response_received_at || trustedClock();
                assertUtc(responseAt, 'response_received_at');
            } else {
                const { verifyForwardResponseTime } = require('./stageDForwardAccounting');
                const checkedAt = trustedClock();
                assertUtc(checkedAt, 'provider response validation time');
                try {
                    verifyForwardResponseTime({
                        transmittedAt: transmissionStartedAt, requestStartedAt: response.request_started_at,
                        responseAt: response.response_received_at, checkedAt, config: quotaConfig,
                        expiresAt: controlledAuthorizationWindow.expiresAt,
                    });
                    responseAt = response.response_received_at;
                } catch (error) {
                    responseTimeError = error;
                    // 只记录可信的本机观测，用于失败终态与诊断，拒绝外部的越界时点。
                    responseAt = Date.parse(checkedAt) >= Date.parse(transmissionStartedAt) ? checkedAt : transmissionStartedAt;
                }
            }
        } catch (error) {
            terminalizePostBoundaryFailure(error);
        }
        if (response.http_status < 200 || response.http_status >= 300) {
            try {
                markRequestTerminal({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, terminalState: 'HTTP_FAILURE_AFTER_TRANSMISSION', at: responseAt, errorClassification: responseTimeError === null ? `HTTP_${response.http_status}` : 'PROVIDER_RESPONSE_TIME_INVALID' });
            } catch (error) {
                reconcileRequired = true;
                throw error;
            }
            // Failure evidence is deliberately separate from market RAW and is written only
            // after the consumed terminal record is durable. A persistence failure therefore
            // cannot resurrect the authorization, request id, or accounting budget.
            let diagnostic;
            try {
                diagnostic = evidencePersistence.persistFailureDiagnostic({
                    runId,
                    requestId,
                    httpStatus: response.http_status,
                    responseReceivedAt: responseAt,
                    headers: response.failure_diagnostic_headers || response.provider_quota || {},
                    rawText: typeof response.raw_text === 'string' ? response.raw_text : '',
                    transportProvenance: response.transport_provenance || null,
                });
            } catch (error) {
                fail('FAILURE_DIAGNOSTIC_PERSISTENCE_FAILED', 'post-boundary failure diagnostic persistence failed after durable terminal accounting');
            }
            if (responseTimeError !== null) throw responseTimeError;
            return Object.freeze({ status: 'HTTP_FAILURE_AFTER_TRANSMISSION', request_id: requestId, run_id: runId, ...diagnostic });
        }
        const terminalizePostResponseFailure = ({ failurePhase, errorCode, raw = null, providerQuota = null } = {}) => {
            try {
                markRequestTerminal({
                    ledgerRoot,
                    expectedRootIdentity: lockedLedgerRootIdentity,
                    requestId,
                    terminalState: 'POST_RESPONSE_PROCESSING_FAILURE',
                    at: responseAt,
                    errorClassification: errorCode,
                    providerQuota,
                });
            } catch (terminalError) {
                reconcileRequired = true;
                throw terminalError;
            }
            try {
                return evidencePersistence.persistPostResponseFailureDiagnostic({
                    runId,
                    requestId,
                    httpStatus: response.http_status,
                    responseReceivedAt: responseAt,
                    failurePhase,
                    errorCode,
                    rawSha256: raw?.raw_sha256 || null,
                    rawEvidenceReference: raw?.raw_evidence_reference || null,
                    observedQuotaHeaders: response.provider_quota || {},
                    transportProvenance: response.transport_provenance || null,
                });
            } catch {
                fail('POST_RESPONSE_DIAGNOSTIC_PERSISTENCE_FAILED', 'post-response diagnostic persistence failed after durable terminal accounting');
            }
        };
        if (typeof response.raw_text !== 'string') {
            const error = Object.assign(new Error('successful response raw_text is required'), { code: 'RAW_PERSISTENCE_FAILED' });
            terminalizePostResponseFailure({ failurePhase: 'RAW_PERSISTENCE', errorCode: 'RAW_PERSISTENCE_FAILED' });
            throw error;
        }
        let persistedRaw;
        try {
            persistedRaw = evidencePersistence.persistRaw({ rawText: response.raw_text });
        } catch (error) {
            terminalizePostResponseFailure({ failurePhase: 'RAW_PERSISTENCE', errorCode: 'RAW_PERSISTENCE_FAILED' });
            throw error;
        }
        if (responseTimeError !== null) {
            terminalizePostResponseFailure({ failurePhase: 'RESPONSE_TIME_VALIDATION', errorCode: 'PROVIDER_RESPONSE_TIME_INVALID', raw: persistedRaw });
            throw responseTimeError;
        }
        let reconciledProviderQuota;
        try {
            reconciledProviderQuota = reconcileProviderQuotaHeaders({
                headers: response.provider_quota,
                quotaConfig,
                expectedRequestCostCredits: quotaConfig.expected_request_cost_credits,
                localConsumedAfterRequest: (forwardOpeningQuota?.reported_used ?? budgetDecision.monthly_used) + quotaConfig.expected_request_cost_credits,
                previousProviderQuota: forwardOpeningQuota ?? latestReconciledProviderQuota(ledger),
            });
        } catch (error) {
            terminalizePostResponseFailure({ failurePhase: 'QUOTA_RECONCILIATION', errorCode: 'PROVIDER_QUOTA_RECONCILIATION_FAILED', raw: persistedRaw });
            throw error;
        }
        let persistedReceipt;
        try {
            const ingestedAt = trustedClock();
            const receipt = createCaptureReceipt({
                capture_id: response.capture_id || requestId,
                acquisition_mode: 'LIVE_CAPTURE',
                request_started_at: response.request_started_at || transmissionStartedAt,
                response_received_at: responseAt,
                ingested_at: ingestedAt,
                http_status: response.http_status,
                sanitized_request_parameters: { regions: 'uk', markets: 'h2h', oddsFormat: 'decimal' },
                response_size_bytes: Buffer.byteLength(response.raw_text),
                raw_sha256: persistedRaw.raw_sha256,
                raw_evidence_reference: persistedRaw.raw_evidence_reference,
                provider_quota: safeObservedQuotaHeaders(response.provider_quota),
                software_version: 'stage-d-live-adapter/1.0.0',
            });
            persistedReceipt = evidencePersistence.persistReceipt({ receipt });
        } catch (error) {
            terminalizePostResponseFailure({
                failurePhase: 'RECEIPT_PERSISTENCE',
                errorCode: 'RECEIPT_PERSISTENCE_FAILED',
                raw: persistedRaw,
                providerQuota: reconciledProviderQuota,
            });
            throw error;
        }
        try {
            markRequestTerminal({ ledgerRoot, expectedRootIdentity: lockedLedgerRootIdentity, requestId, terminalState: 'RESPONSE_RECEIVED', at: responseAt, receiptEvidenceReference: persistedReceipt.receipt_evidence_reference, providerQuota: reconciledProviderQuota });
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        const evidence = Object.freeze({ ...response, ...persistedRaw, ...persistedReceipt, raw_text: response.raw_text, response_received_at: responseAt });
        let freshAuthorityBeforePublication;
        try {
            freshAuthorityBeforePublication = openMarketEvidenceAuthoritySnapshot(authoritySnapshotOptions);
            assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
            if (!isVerifiedMarketEvidenceAuthoritySnapshot(freshAuthorityBeforePublication)) fail('AUTHORITY_REOPEN_FAILED', 'fresh authority reopen failed before duplicate classification');
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        const duplicate = classifyDuplicateCapture({ authoritySnapshot: freshAuthorityBeforePublication, evidence });
        if (duplicate.duplicate) {
            let reopened;
            try {
                assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
                reopened = openMarketEvidenceAuthoritySnapshot(authoritySnapshotOptions);
                if (!isVerifiedMarketEvidenceAuthoritySnapshot(reopened)) fail('AUTHORITY_REOPEN_FAILED', 'duplicate capture authority reopen failed');
                // The descriptor held by the reopen pins the bytes, while this
                // final generation check prevents a replaced public path from
                // being reported as a successful no-op after the reopen.
                assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
            } catch (error) {
                reconcileRequired = true;
                throw error;
            }
            return Object.freeze({ status: duplicate.policy, request_id: requestId, run_id: runId, duplicate, fresh_authority_snapshot: reopened });
        }
        const candidate = await candidateBuilder.build({ authoritySnapshot: freshAuthorityBeforePublication, evidence });
        if (!isVerifiedProspectiveTransactionCandidate(candidate)) fail('UNVERIFIED_CANDIDATE', 'candidate builder did not return a verified transaction candidate');
        try {
            assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
            const publication = await transactionPublisher.publish(candidate);
            assertDirectoryIdentity(canonicalAuthorityRoot, canonicalAuthorityRootIdentity, 'transaction authority root');
            return Object.freeze({ status: 'PUBLISHED_TRANSACTION_V1', request_id: requestId, run_id: runId, publication });
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        })();
    } catch (error) {
        cycleError = error;
    } finally {
        try {
            if (!reconcileRequired && generationBound) {
                try {
                    bindStageDRunLockGeneration(token, { ledgerRoot, expectedLedgerIdentity: forwardBinding?.ledger_identity ?? null });
                } catch (error) {
                    reconcileRequired = true;
                    finalizationError = error;
                }
            }
            if (reconcileRequired) {
                deployment?.markUnknown();
                abandonStageDRunLock(token);
            } else {
                releaseControlledLedgerLock(token, deployment?.markUnknown);
            }
        } finally {
            closeDirectoryDescriptor(authorityDescriptor);
        }
    }
    if (finalizationError) throw finalizationError;
    if (!intentPersisted && reconcileRequired) fail('REQUEST_INTENT_RECONCILIATION_REQUIRED', 'request intent outcome is ambiguous; manual reconciliation is required');
    if (cycleError) throw cycleError;
    return cycleResult;
}

function buildOfflineStageDRunPlan({ operationRoot, ledgerRoot, authoritySnapshot, quotaConfig = null, quotaConfigSha256 = null, quotaAdjudication = null, quotaAdjudicationSha256 = null, quotaAdjudicationPredecessor = null, quotaAdjudicationPredecessorSha256 = null, expectedSourceMainSha = null, expectedSourceMainTreeSha = null, runId, now, runLockTrustRoot } = {}) {
    assertPlainObject(authoritySnapshot, 'authoritySnapshot');
    if (!/^tx_[a-f0-9]{64}$/.test(authoritySnapshot.head_transaction_id || '') || !/^[a-f0-9]{64}$/.test(authoritySnapshot.state_hash || '')) {
        fail('AUTHORITY_NOT_READY', 'canonical Stage C authority must reopen before a Stage D cycle is planned');
    }
    assertToken(runId, 'run_id');
    assertUtc(now, 'run now');
    const token = acquireStageDRunLock({ operationRoot, runId, acquiredAt: now, runLockTrustRoot });
    let reconcileRequired = false;
    try {
        try {
            bindStageDRunLockGeneration(token, { ledgerRoot });
        } catch (error) {
            reconcileRequired = true;
            throw error;
        }
        let ledger;
        let ledgerState;
        try {
            ledger = readRequestLedger({ ledgerRoot });
            ledgerState = { status: 'READY', epoch_id: ledger.epoch.epoch_id, usage: ledgerUsageSummary(ledger) };
        } catch (error) {
            ledgerState = { status: 'BLOCKED', code: error.code || 'REQUEST_LEDGER_UNAVAILABLE', message: error.message };
        }
        let budget;
        try {
            if (!ledger) fail('REQUEST_LEDGER_UNAVAILABLE', 'request ledger is unavailable');
            budget = assertRequestBudget({
                ledger,
                quotaConfig,
                quotaConfigSha256,
                quotaAdjudication,
                quotaAdjudicationSha256,
                quotaAdjudicationPredecessor,
                quotaAdjudicationPredecessorSha256,
                expectedSourceMainSha,
                expectedSourceMainTreeSha,
                runId,
                now,
                requestedUnits: EXPECTED_REQUEST_COST_CREDITS,
            });
        } catch (error) {
            budget = { allowed: false, code: error.code || 'REQUEST_BUDGET_DENIED', message: error.message };
        }
        return Object.freeze({
            schema_version: 'footballprediction-stage-d-offline-run-plan/v1',
            mode: 'OFFLINE_DRY_RUN',
            run_id: runId,
            scheduler_decision: 'EXTERNAL_SCHEDULER_DISABLED__ONE_CYCLE_ADMITTED_FOR_OFFLINE_PLANNING_ONLY',
            canonical_authority: {
                head_transaction_id: authoritySnapshot.head_transaction_id,
                state_hash: authoritySnapshot.state_hash,
                observation_count: authoritySnapshot.observations?.length ?? null,
            },
            run_lock: 'ACQUIRED_AND_CLEANLY_RELEASED',
            ledger: ledgerState,
            request_budget: budget,
            would_acquire: { provider: PROVIDER, market_scope: MARKET_SCOPE, transmission_permitted: false },
            would_publish: { authority: 'transaction-v1-only', canonical_authority_mutation_permitted: false },
            provider_requests: 0,
            canonical_authority_writes: 0,
        });
    } finally {
        if (reconcileRequired) abandonStageDRunLock(token);
        else releaseStageDRunLock(token);
    }
}

function classifyDuplicateCapture({ authoritySnapshot, evidence }) {
    assertPlainObject(authoritySnapshot, 'authoritySnapshot');
    assertPlainObject(evidence, 'acquisition evidence');
    if (!/^[a-f0-9]{64}$/.test(evidence.raw_sha256 || '')) fail('EVIDENCE_PERSISTENCE_REQUIRED', 'raw_sha256 is required for duplicate capture governance');
    const bindings = Array.isArray(authoritySnapshot.capture_bindings) ? authoritySnapshot.capture_bindings : [];
    const duplicate = bindings.find(binding => binding?.provider === PROVIDER && binding?.raw_sha256 === evidence.raw_sha256);
    return Object.freeze(duplicate
        ? { duplicate: true, policy: 'NO_OP_DUPLICATE_RAW_HASH', prior_capture_id: duplicate.capture_id }
        : { duplicate: false, policy: 'PUBLISH_TRANSACTION_V1' });
}

module.exports = {
    EPOCH_SCHEMA_VERSION,
    LEDGER_SCHEMA_VERSION,
    RUN_LOCK_SCHEMA_VERSION,
    RUN_LOCK_GENERATION_SCHEMA_VERSION,
    QUOTA_SCHEMA_VERSION,
    CONTROLLED_AUTHORIZATION_SCHEMA_VERSION,
    CONTROLLED_AUTHORIZATION_STATUS,
    CONTROLLED_AUTHORIZATION_MISSION,
    EPOCH_FILE,
    ENTRY_DIRECTORY,
    RUN_LOCK_FILE,
    runLockParentFile,
    runLockAncestorFile,
    runLockTrustFile,
    runLockGenerationFile,
    PROVIDER,
    SUBSCRIPTION_TIER,
    QUOTA_EVIDENCE_CLASS,
    QUOTA_RESET_RULE,
    LOCAL_LEDGER_AUTOMATIC_ZERO_ON_CALENDAR_CHANGE,
    CONFIGURED_MARKETS,
    CONFIGURED_REGIONS,
    STAGE_D_MARKET_COUNT,
    STAGE_D_REGION_COUNT,
    EXPECTED_REQUEST_COST_CREDITS,
    MAX_PROVIDER_REQUESTS_PER_CYCLE,
    REQUIRED_QUOTA_HEADERS,
    QUOTA_ADJUDICATION_SCHEMA_VERSION,
    QUOTA_ADJUDICATION_SUCCESSOR_SCHEMA_VERSION,
    QUOTA_ADJUDICATION_POLICY_VERSION,
    QUOTA_ADJUDICATION_REASON,
    QUOTA_ADJUDICATION_EFFECT_CLASSIFICATION,
    QUOTA_ADJUDICATION_USAGE_BASIS,
    QUOTA_ADJUDICATION_FILE_PATTERN,
    resolveStageDGitSourceBinding,
    POST_RESPONSE_FAILURE_DIAGNOSTIC_SCHEMA_VERSION,
    MARKET_SCOPE,
    HISTORICAL_PRE_EPOCH_REQUEST_TOTAL,
    HISTORICAL_PRE_EPOCH_EXACT_TOTAL,
    initializeRequestAccountingEpoch,
    readRequestLedger,
    recordRequestIntent,
    markTransmissionStarted,
    markRequestTerminal,
    ledgerUsageSummary,
    inspectStageDRunLock,
    acquireStageDRunLock,
    releaseStageDRunLock,
    bindStageDRunLockGeneration,
    validateQuotaConfiguration,
    validateQuotaAdjudication,
    createStageDQuotaAdjudication,
    createStageDQuotaAdjudicationSuccessor,
    readBoundQuotaAdjudication,
    persistStageDQuotaAdjudication,
    validateProviderQuotaRecord,
    reconcileProviderQuotaHeaders,
    getStageDControlledAuthorizationContract,
    createStageDTestRuntimeAuthorization,
    createStageDTestQuotaConfiguration,
    assertRequestBudget,
    createStageDEvidencePersistence,
    createStageDFakeTransport,
    createStageDOddsApiTransport,
    createStageDCandidateBuilder,
    createStageDProspectiveCandidateBuilder,
    createStageDFakePublisher,
    createStageDTransactionPublisher,
    createStageDProductionComponents,
    buildOfflineStageDRunPlan,
    executeStageDControlledInitialization,
    classifyDuplicateCapture,
    executeStageDOneCycle,
};
