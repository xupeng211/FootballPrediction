'use strict';

const { isUtcTimestamp } = require('../market_evidence/contracts');

const KICKOFF_TOLERANCE_SECONDS = 900;

function normalizeIdentityText(value) {
    return String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

function matchOddsFixture(event, teamByName, fixtures, competitionId, season) {
    const home = teamByName.get(normalizeIdentityText(event.home_team));
    const away = teamByName.get(normalizeIdentityText(event.away_team));
    const result = { home, away, candidate: undefined, candidateCount: 0, delta: null };
    if (event.sport_key !== 'soccer_epl') return { ...result, reason: 'UNKNOWN_COMPETITION' };
    if (!home) return { ...result, reason: 'UNKNOWN_HOME_TEAM' };
    if (!away) return { ...result, reason: 'UNKNOWN_AWAY_TEAM' };
    const candidates = fixtures.filter(fixture => fixture.canonical_home_team_id === home.canonical_team_id &&
        fixture.canonical_away_team_id === away.canonical_team_id &&
        fixture.canonical_competition_id === competitionId && fixture.season === season);
    result.candidateCount = candidates.length;
    if (candidates.length === 0) return { ...result, reason: 'NO_FIXTURE_CANDIDATE' };
    if (candidates.length > 1) return { ...result, reason: 'MULTIPLE_FIXTURE_CANDIDATES' };
    const [candidate] = candidates;
    result.candidate = candidate;
    if (!isUtcTimestamp(event.commence_time)) return { ...result, reason: 'INVALID_KICKOFF_UTC' };
    const delta = Math.abs(Date.parse(candidate.scheduled_kickoff_utc) - Date.parse(event.commence_time)) / 1000;
    return { ...result, delta, reason: delta > KICKOFF_TOLERANCE_SECONDS ? 'KICKOFF_CONFLICT' : null };
}

module.exports = { KICKOFF_TOLERANCE_SECONDS, normalizeIdentityText, matchOddsFixture };
