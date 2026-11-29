'use strict';

// lifecycle: permanent
// 只读重验赛程。结果不颁发身份裁决、赔率发布或采集权限。
const {
    EPL_FIXTURES_PER_SEASON, extractNextData, extractPageIdentity, classifyFixtureRejection,
    isStrictAbsoluteTimestamp, isNumericExternalId,
} = require('../fotmob/FotMobCandidateExporter');
const { isUtcTimestamp, sha256Text } = require('../market_evidence/contracts');
const { allocationAuthorityFor } = require('./VerifiedAllocationAuthority');
const { normalizeIdentityText: normalize, matchOddsFixture } = require('./identityRules');

const COMPETITION = 'cmp_epl';
const SEASON = '2026/2027';
const FORMAT = 'footballprediction-epl-checked-kickoffs/v1';
const ALIASES = ['bournemouth', 'brighton and hove albion'];

function readFotMobSchedule(text) {
    const page = extractNextData(text);
    const identity = extractPageIdentity(page);
    const rows = page?.props?.pageProps?.fixtures?.allMatches;
    if (identity?.league_id !== '47' || identity.season_canonical !== SEASON ||
        !Array.isArray(rows) || rows.length !== EPL_FIXTURES_PER_SEASON) {
        throw new Error('FotMob 赛程必须是英超 2026/27 完整赛季');
    }
    return rows.map(row => {
        if (classifyFixtureRejection(row) || !isStrictAbsoluteTimestamp(row.status.utcTime)) {
            throw new Error('FotMob 赛程缺少有效比赛编号、主客队或开球时间');
        }
        // 赛程字段和赛果状态分别核对。进行中的比赛保留计划时间。
        const unavailable = row.status.cancelled === true ||
            ['Ab', 'Postp', 'Postponed'].includes(row.status.reason?.short);
        return {
            fotmob_match_id: String(row.id).trim(),
            home_team: row.home.name,
            away_team: row.away.name,
            kickoff_utc: new Date(row.status.utcTime).toISOString(),
            available: !unavailable,
        };
    });
}

function readCheckedSchedule(text) {
    const document = JSON.parse(text);
    if (document?.schema_version !== FORMAT || document?.season !== SEASON ||
        !Array.isArray(document.fixtures) || !document.fixtures.length || document.fixtures.length > EPL_FIXTURES_PER_SEASON) {
        throw new Error('已核对赛程的格式或赛季无效');
    }
    return document.fixtures.map(row => {
        if (typeof row?.source_url !== 'string' || !/^https:\/\/www\.skysports\.com\/football(?:-scores-fixtures\/|\/)[\w/-]+$/.test(row.source_url)) {
            throw new Error('逐场核对需要可查的 Sky Sports 赛程来源链接');
        }
        return { ...row, available: true };
    });
}

function verifyScheduleRows(rows, universe) {
    const oldFixtures = new Map(universe.snapshot.fixtures.map(fixture => [fixture.provider_alias.provider_event_id, fixture]));
    const teams = new Map(universe.teamRegistry.teams.map(team => [team.canonical_team_id, normalize(team.canonical_name)]));
    const updated = new Map();
    for (const row of rows) {
        const id = row?.fotmob_match_id;
        const previous = oldFixtures.get(id);
        if (typeof id !== 'string' || !isNumericExternalId(id) || !previous || updated.has(id)) {
            throw new Error('新赛程含未知或重复的 FotMob 比赛编号');
        }
        if (typeof row.home_team !== 'string' || typeof row.away_team !== 'string' ||
            normalize(row.home_team) !== teams.get(previous.canonical_home_team_id) ||
            normalize(row.away_team) !== teams.get(previous.canonical_away_team_id)) {
            throw new Error('新赛程与原比赛的主客队身份不一致');
        }
        if (typeof row.kickoff_utc !== 'string' || !isUtcTimestamp(row.kickoff_utc)) {
            throw new Error('新赛程需要有效的 UTC 开球时间');
        }
        updated.set(id, { fixture: previous, kickoff: row.kickoff_utc, available: row.available });
    }
    return updated;
}

function oddsTeamLookup(teams, teamMappings) {
    const names = new Map(teams.map(team => [normalize(team.canonical_name), team]));
    if (names.size !== teams.length || names.has('')) throw new Error('原球队名称存在歧义');
    for (const alias of ALIASES) {
        const canonical = names.get(normalize(teamMappings?.[alias]));
        if (!canonical || (names.has(alias) && names.get(alias) !== canonical)) {
            throw new Error('已核实的赔率队名必须唯一对应赛程球队');
        }
        names.set(alias, canonical);
    }
    return names;
}

function reviewOddsFixtures({ universe, oddsRawText, oddsRawSha256, receivedAt, schedule, teamMappings, checkedAt }) {
    allocationAuthorityFor(universe);
    if (typeof schedule?.text !== 'string' || sha256Text(schedule.text) !== schedule.sha256) {
        throw new Error('新赛程文件的摘要与核对值不符');
    }
    if (![schedule.observedAt, receivedAt, checkedAt].every(isUtcTimestamp) ||
        Date.parse(schedule.observedAt) > Date.parse(checkedAt) || Date.parse(receivedAt) > Date.parse(checkedAt)) {
        throw new Error('赛程观测、赔率接收或核对时间无效');
    }
    const useFotMob = schedule.format === 'fotmob';
    if (!useFotMob && schedule.format !== 'checked') throw new Error('未知赛程证据格式');
    const rows = useFotMob ? readFotMobSchedule(schedule.text) : readCheckedSchedule(schedule.text);
    const updated = verifyScheduleRows(rows, universe);
    if (useFotMob && updated.size !== universe.snapshot.fixtures.length) throw new Error('FotMob 赛程比赛编号覆盖不完整');
    if (sha256Text(oddsRawText) !== oddsRawSha256) throw new Error('赔率原件摘要不符');
    const odds = JSON.parse(oddsRawText);
    if (!Array.isArray(odds)) throw new Error('赔率原件必须是赛事实体列表');
    const teamByName = oddsTeamLookup(universe.teamRegistry.teams, teamMappings);
    const fixtures = universe.snapshot.fixtures.map(fixture => ({
        ...fixture,
        scheduled_kickoff_utc: updated.get(fixture.provider_alias.provider_event_id)?.kickoff ?? fixture.scheduled_kickoff_utc,
    }));
    const seen = new Set();
    const matchedFixtureCounts = new Map();
    const candidateMatches = odds.map(event => {
        if (typeof event?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.id) || seen.has(event.id)) {
            throw new Error('赔率原件含无效或重复的比赛编号');
        }
        seen.add(event.id);
        const match = matchOddsFixture(event, teamByName, fixtures, COMPETITION, SEASON);
        const update = updated.get(match.candidate?.provider_alias.provider_event_id);
        let reason = match.reason;
        if ((!reason || reason === 'KICKOFF_CONFLICT') && !update?.available) reason = 'KICKOFF_EVIDENCE_UNAVAILABLE';
        if (!reason && Date.parse(receivedAt) >= Math.min(Date.parse(update.kickoff), Date.parse(event.commence_time))) {
            reason = 'ODDS_NOT_PREMATCH';
        }
        if (reason) return { provider_event_id: event.id, status: 'UNMATCHED', reason };
        const fixtureId = update.fixture.canonical_fixture_id;
        matchedFixtureCounts.set(fixtureId, (matchedFixtureCounts.get(fixtureId) || 0) + 1);
        return {
            provider_event_id: event.id,
            status: 'MATCHED',
            canonical_fixture_id: update.fixture.canonical_fixture_id,
            canonical_event_id: update.fixture.canonical_event_id,
            original_kickoff_utc: update.fixture.scheduled_kickoff_utc,
            reviewed_kickoff_utc: update.kickoff,
        };
    });
    const matches = candidateMatches.map(row => {
        if (matchedFixtureCounts.get(row.canonical_fixture_id) > 1) {
            return { provider_event_id: row.provider_event_id, status: 'UNMATCHED', reason: 'MULTIPLE_ODDS_EVENTS_FOR_FIXTURE' };
        }
        return row;
    });
    return {
        mode: 'READ_ONLY_FIXTURE_RECONCILIATION',
        schedule_sha256: schedule.sha256,
        schedule_observed_at: schedule.observedAt,
        odds_received_at: receivedAt,
        odds_raw_sha256: oddsRawSha256,
        checked_at: checkedAt,
        schedule_fixture_count: updated.size,
        odds_event_count: matches.length,
        matched_count: matches.filter(row => row.status === 'MATCHED').length,
        matches,
    };
}

module.exports = { reviewOddsFixtures };
