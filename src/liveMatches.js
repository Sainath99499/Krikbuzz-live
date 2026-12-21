// Real live cricket matches from ESPN's public scorepanel API (no key needed).
// The server polls and caches so every visitor shares one upstream call.
const DEFAULT_URL = 'https://site.api.espn.com/apis/site/v2/sports/cricket/scorepanel';

export function normalizeScorepanel(payload) {
  const matches = [];
  for (const group of payload?.scores || []) {
    const league = group.leagues?.[0] || {};
    for (const event of group.events || []) {
      const competition = event.competitions?.[0] || {};
      const status = event.status?.type || competition.status?.type || {};
      const state = status.state === 'in' ? 'live' : status.state === 'post' ? 'completed' : 'upcoming';
      matches.push({
        id: `espn-${event.id}`,
        eventId: String(event.id),
        seriesId: String(league.id ?? event.leagueId ?? ''),
        series: league.name || 'Cricket',
        name: event.name || event.shortName || 'Match',
        shortName: event.shortName || event.name || 'Match',
        date: event.date || competition.startDate || null,
        state,
        status: event.status?.summary || status.detail || status.description || '',
        statusDetail: status.shortDetail || status.detail || '',
        venue: competition.venue?.fullName || competition.venue?.name || '',
        teams: (competition.competitors || []).map((c) => ({
          id: String(c.team?.id ?? c.id ?? ''),
          name: c.team?.displayName || c.team?.name || 'Team',
          abbreviation: c.team?.abbreviation || '',
          score: c.score || '',
          winner: c.winner === 'true' || c.winner === true,
          innings: (c.linescores || []).map((l) => ({
            period: l.period, runs: l.runs, wickets: l.wickets, overs: l.overs,
            isBatting: Boolean(l.isBatting), description: l.description || '',
          })),
        })),
      });
    }
  }
  const rank = { live: 0, upcoming: 1, completed: 2 };
  return matches.sort((a, b) => rank[a.state] - rank[b.state]
    || String(a.date).localeCompare(String(b.date)));
}

export function askLiveMatch(question, match) {
  const q = String(question || '').toLowerCase();
  const scoreLine = match.teams.map((t) => `${t.name} ${t.score || 'yet to bat'}`).join(', ');
  if (/\b(score|who.*winning|status|result|won|winning)\b/.test(q)) {
    return `${match.name} (${match.series}): ${scoreLine}. ${match.status}`.trim();
  }
  if (/\b(when|start|date|time)\b/.test(q) && match.date) {
    return `${match.name} ${match.state === 'upcoming' ? 'starts' : 'started'} at ${new Date(match.date).toUTCString()}.`;
  }
  if (/\b(where|venue|ground|stadium)\b/.test(q)) {
    return match.venue ? `${match.name} is being played at ${match.venue}.`
      : `I don't have the venue for ${match.name} in the live data.`;
  }
  if (/\b(series|tournament|competition)\b/.test(q)) {
    return `${match.name} is part of the ${match.series}.`;
  }
  if (/\b(team|playing|vs|versus|against)\b/.test(q)) {
    return `${match.teams.map((t) => t.name).join(' vs ')} — ${match.status || match.state}.`;
  }
  return `I can only answer from the live score data I have for ${match.name} (${scoreLine}). I don't have ball-by-ball or player-level data for this match, so I can't answer that reliably.`;
}

export function createLiveMatches(options = {}) {
  const url = options.url || process.env.LIVE_MATCHES_URL || DEFAULT_URL;
  const ttlMs = options.ttlMs ?? Number(process.env.LIVE_MATCHES_TTL_MS || 45000);
  const fetcher = options.fetcher || (async () => {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`live feed HTTP ${res.status}`);
    return res.json();
  });
  let cache = null;
  let inflight = null;

  async function getMatches() {
    if (cache && Date.now() - cache.fetchedAt < ttlMs) return cache;
    if (!inflight) {
      inflight = (async () => {
        try {
          const matches = normalizeScorepanel(await fetcher());
          cache = { matches, fetchedAt: Date.now(), source: 'ESPN scorepanel' };
        } catch (err) {
          if (!cache) throw err;
          cache = { ...cache, stale: true, error: err.message };
        } finally {
          inflight = null;
        }
        return cache;
      })();
    }
    return inflight;
  }

  return { getMatches };
}
