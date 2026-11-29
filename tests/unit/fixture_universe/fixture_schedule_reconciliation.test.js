'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractFixtures, extractNextData } = require('../../../src/infrastructure/fotmob/FotMobCandidateExporter');
const { seedFotMobFixtureUniverse, resolveOddsEvents } = require('../../../src/infrastructure/fixture_universe/FixtureUniverse');
const { reviewOddsFixtures } = require('../../../src/infrastructure/fixture_universe/FixtureScheduleReconciliation');
const { sha256Text } = require('../../../src/infrastructure/market_evidence/contracts');
const { team_mappings: teamMappings } = require('../../../config/recon_config.json');

const FIRST_KICKOFF = '2026-11-28T15:00:00Z';
const UPDATED_KICKOFF = '2026-11-29T14:05:00Z';
const CHECKED_AT = '2026-11-29T15:00:00Z';
const RECEIVED_AT = '2026-11-28T09:00:00Z';

function render(rows) {
    const page = { query: { season: '2026/2027' }, props: { pageProps: { details: { id: 47 }, fixtures: { allMatches: rows } } } };
    return '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify(page) + '</script>';
}

function baseline() {
    const rows = Array.from({ length: 380 }, (_, index) => ({
        id: String(index + 1),
        home: { name: index ? 'Home ' + index : 'AFC Bournemouth' },
        away: { name: index ? 'Away ' + index : 'Brighton & Hove Albion' },
        status: { utcTime: FIRST_KICKOFF },
    }));
    const originalHtml = render(rows);
    const universe = seedFotMobFixtureUniverse({ rawHtml: originalHtml, rawSha256: sha256Text(originalHtml) });
    const event = {
        id: 'event-1', sport_key: 'soccer_epl', home_team: 'Bournemouth', away_team: 'Brighton and Hove Albion',
        commence_time: UPDATED_KICKOFF,
    };
    return { rows, originalHtml, universe, event };
}

function review(universe, event, text, format = 'fotmob', overrides = {}) {
    const oddsRawText = JSON.stringify([event]);
    return reviewOddsFixtures({
        universe, oddsRawText, oddsRawSha256: sha256Text(oddsRawText), receivedAt: RECEIVED_AT, teamMappings,
        schedule: { text, sha256: sha256Text(text), observedAt: CHECKED_AT, format }, checkedAt: CHECKED_AT, ...overrides,
    });
}

test('新赛程保留进行中的比赛和原编号，旧赛果导出及历史匹配保持原语义', () => {
    const { rows, universe, event } = baseline();
    const original = universe.snapshot.fixtures.find(row => row.provider_alias.provider_event_id === '1');
    rows[0].status.utcTime = UPDATED_KICKOFF;
    for (const row of rows.slice(0, 4)) Object.assign(row.status, { started: true, finished: false });
    const newPage = render(rows);
    assert.equal(extractFixtures(extractNextData(newPage)).fixtures.length, 376);
    const result = review(universe, event, newPage);
    assert.equal(result.schedule_fixture_count, 380);
    assert.equal(result.matched_count, 1);
    assert.deepEqual(result.matches[0], {
        provider_event_id: event.id, status: 'MATCHED', canonical_fixture_id: original.canonical_fixture_id,
        canonical_event_id: original.canonical_event_id, original_kickoff_utc: FIRST_KICKOFF,
        reviewed_kickoff_utc: '2026-11-29T14:05:00.000Z',
    });
    assert.equal(result.schedule_observed_at, CHECKED_AT);
    assert.equal(result.odds_received_at, RECEIVED_AT);
    assert.equal(original.scheduled_kickoff_utc, FIRST_KICKOFF);
    const odds = JSON.stringify([event]);
    assert.equal(resolveOddsEvents({
        universe, oddsRawText: odds, oddsRawSha256: sha256Text(odds), decidedAt: RECEIVED_AT,
    }).decisions[0].quarantine_reason, 'UNKNOWN_HOME_TEAM');
});

test('保留时间偏差门槛，排除赛中报价和已取消赛程', () => {
    const { rows, universe, event } = baseline();
    rows[0].status.utcTime = UPDATED_KICKOFF;
    const newPage = render(rows);
    assert.equal(review(universe, { ...event, commence_time: '2026-11-29T14:20:00Z' }, newPage).matched_count, 1);
    assert.equal(review(universe, { ...event, commence_time: '2026-11-29T14:20:01Z' }, newPage).matches[0].reason, 'KICKOFF_CONFLICT');
    assert.equal(review(universe, event, newPage, 'fotmob', { receivedAt: UPDATED_KICKOFF }).matches[0].reason, 'ODDS_NOT_PREMATCH');
    rows[0].status.cancelled = true;
    assert.equal(review(universe, event, render(rows)).matches[0].reason, 'KICKOFF_EVIDENCE_UNAVAILABLE');
});

test('拒绝重复编号、主客队变化、摘要不符和未来核对证据', () => {
    const { rows, originalHtml, universe, event } = baseline();
    const [row] = rows;
    const swapped = [{ ...row, home: row.away, away: row.home }, ...rows.slice(1)];
    assert.throws(() => review(universe, event, render(swapped)), /主客队身份/);
    const duplicate = [row, row, ...rows.slice(2)];
    assert.throws(() => review(universe, event, render(duplicate)), /重复/);
    const evidence = { text: originalHtml, sha256: 'a'.repeat(64), observedAt: CHECKED_AT, format: 'fotmob' };
    assert.throws(() => review(universe, event, originalHtml, 'fotmob', { schedule: evidence }), /摘要/);
    evidence.sha256 = sha256Text(originalHtml);
    evidence.observedAt = '2026-11-30T08:00:00Z';
    assert.throws(() => review(universe, event, originalHtml, 'fotmob', { schedule: evidence }), /时间/);
});

test('独立核对只认有证据的场次，赛程来源链接不可缺失', () => {
    const { universe, event } = baseline();
    const doc = {
        schema_version: 'footballprediction-epl-checked-kickoffs/v1', season: '2026/2027',
        fixtures: [{
            fotmob_match_id: '1', home_team: 'AFC Bournemouth', away_team: 'Brighton & Hove Albion',
            kickoff_utc: UPDATED_KICKOFF, source_url: 'https://www.skysports.com/football-scores-fixtures/2026-11-29',
        }],
    };
    assert.equal(review(universe, event, JSON.stringify(doc), 'checked').matched_count, 1);
    const second = { ...event, id: 'event-2', home_team: 'Home 1', away_team: 'Away 1' };
    assert.equal(review(universe, second, JSON.stringify(doc), 'checked').matches[0].reason, 'KICKOFF_EVIDENCE_UNAVAILABLE');
    delete doc.fixtures[0].source_url;
    assert.throws(() => review(universe, event, JSON.stringify(doc), 'checked'), /来源链接/);
});

test('同一场赛程收到两个赔率比赛编号时隔离两条对应关系', () => {
    const { rows, universe, event } = baseline();
    rows[0].status.utcTime = UPDATED_KICKOFF;
    const oddsRawText = JSON.stringify([event, { ...event, id: 'event-2' }]);
    const result = review(universe, event, render(rows), 'fotmob', { oddsRawText, oddsRawSha256: sha256Text(oddsRawText) });
    assert.equal(result.matched_count, 0);
    assert.deepEqual(result.matches.map(row => row.reason), ['MULTIPLE_ODDS_EVENTS_FOR_FIXTURE', 'MULTIPLE_ODDS_EVENTS_FOR_FIXTURE']);
});
