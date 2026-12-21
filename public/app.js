'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  matches: [],
  selectedId: localStorage.getItem('krikbuzz:selectedMatch') || null,
  token: localStorage.getItem('krikbuzz:token') || null,
  user: null,
  authMode: 'login',
  fetchedAt: null,
  filter: 'all',
  search: '',
  favourites: new Set(JSON.parse(localStorage.getItem('krikbuzz:favourites') || '[]')),
  lastScoreText: '',
  nextRefreshAt: Date.now() + 60000,
};

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

function selected() {
  return state.matches.find((m) => m.id === state.selectedId) || state.matches[0] || null;
}

function stateLabel(match) {
  return match.state === 'live' ? '● LIVE' : match.state === 'upcoming' ? 'Upcoming' : 'Result';
}

function renderScore() {
  const match = selected();
  $('score-loading').hidden = true;
  if (!match) {
    $('score-content').hidden = true;
    $('connection-text').textContent = 'No matches';
    return;
  }
  state.selectedId = match.id;
  localStorage.setItem('krikbuzz:selectedMatch', match.id);
  $('score-content').hidden = false;
  $('live-badge').textContent = stateLabel(match);
  $('series-label').textContent = match.series;
  $('updated-label').textContent = state.fetchedAt
    ? `Updated ${new Date(state.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : '';
  $('match-teams').innerHTML = match.teams.map((team) => `
    <div class="match-team${team.winner ? ' winner' : ''}">
      <span class="team-name">${esc(team.name)}</span>
      <span class="team-score">${esc(team.score || 'Yet to bat')}</span>
    </div>`).join('');
  $('status-line').textContent = match.status || '';
  $('venue-line').textContent = [match.venue, match.date
    ? new Date(match.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '']
    .filter(Boolean).join(' · ');
  $('score-live-region').textContent = `${match.name}. ${match.teams.map((t) => `${t.name} ${t.score}`).join(', ')}. ${match.status}`;
  const scoreText = match.teams.map((x) => x.score).join('|');
  if (state.lastScoreText && scoreText !== state.lastScoreText) {
    $('match-teams').classList.remove('score-flash');
    void $('match-teams').offsetWidth;
    $('match-teams').classList.add('score-flash');
  }
  state.lastScoreText = scoreText;
  renderWinProb(match);
  const fav = state.favourites.has(match.id);
  $('fav-btn').textContent = fav ? '★ Favourite' : '☆ Favourite';
  $('fav-btn').setAttribute('aria-pressed', String(fav));
  $('chat-context').textContent = `Chatting about ${match.name} (${match.series}).`;
  $('predict-context').textContent = match.state === 'completed'
    ? `${match.name} is completed — predictions are locked.`
    : `Who wins ${match.name}?`;
  $('predict-teams').innerHTML = match.teams.map((team) => `
    <button type="button" class="bucket" data-predict-team="${esc(team.name)}"
      ${match.state === 'completed' ? 'disabled' : ''}>${esc(team.name)}</button>`).join('');
  for (const btn of document.querySelectorAll('[data-predict-team]')) {
    btn.addEventListener('click', () => predict(btn.dataset.predictTeam));
  }
  $('connection-text').textContent = match.state === 'live' ? 'Live' : 'Updated';
}

function visibleMatches() {
  return state.matches.filter((match) => {
    if (state.filter === 'favourites' && !state.favourites.has(match.id)) return false;
    if (['live', 'upcoming', 'completed'].includes(state.filter) && match.state !== state.filter) return false;
    if (state.search && !`${match.name} ${match.series}`.toLowerCase().includes(state.search)) return false;
    return true;
  }).sort((x, y) => Number(state.favourites.has(y.id)) - Number(state.favourites.has(x.id)));
}

function renderList() {
  const visible = visibleMatches();
  $('matches-empty').hidden = visible.length > 0;
  $('match-list').innerHTML = visible.map((match) => `
    <button type="button" class="match-card" data-match-id="${esc(match.id)}"
      aria-current="${match.id === state.selectedId}">
      <div class="series">${state.favourites.has(match.id) ? '★ ' : ''}${esc(match.series)} · <span class="state-${match.state}">${stateLabel(match)}</span></div>
      <div class="teams">${esc(match.name)}</div>
      <div class="scores">${match.teams.map((t) => `${esc(t.abbreviation || t.name)} ${esc(t.score || '')}`).join(' &nbsp;·&nbsp; ')}</div>
      <div class="status">${esc(match.status)}</div>
    </button>`).join('');
  for (const card of document.querySelectorAll('[data-match-id]')) {
    card.addEventListener('click', () => {
      state.selectedId = card.dataset.matchId;
      renderScore();
      renderList();
      loadChat();
      loadPredictions();
      loadScorecard();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }
}

async function loadMatches() {
  try {
    const data = await api('/api/live-matches');
    state.matches = data.matches;
    state.fetchedAt = data.fetchedAt;
    localStorage.setItem('krikbuzz:liveMatches', JSON.stringify(data));
    $('error-banner').hidden = true;
  } catch (err) {
    const cached = localStorage.getItem('krikbuzz:liveMatches');
    if (cached) {
      const data = JSON.parse(cached);
      state.matches = data.matches;
      state.fetchedAt = data.fetchedAt;
    } else {
      $('error-text').textContent = 'Could not load live matches. The feed may be unavailable right now.';
      $('error-banner').hidden = false;
    }
  }
  renderScore();
  renderList();
}


/* ---------- interactive: win predictor ---------- */
function parseScore(score) {
  const m = String(score || '').match(/(\d+)(?:\/(\d+))?\s*(?:\(([\d.]+)\/(\d+) ov)?/);
  if (!m) return null;
  return { runs: Number(m[1]), wickets: m[2] ? Number(m[2]) : 10,
    overs: m[3] ? Number(m[3]) : null, maxOvers: m[4] ? Number(m[4]) : null };
}

function renderWinProb(match) {
  const box = $('win-prob');
  const [a, b] = match.teams;
  if (!a || !b || match.state !== 'live') { box.hidden = true; return; }
  const sa = parseScore(a.score.split('&').pop());
  const sb = parseScore(b.score.split('&').pop());
  if (!sa || !sb || (!sa.runs && !sb.runs)) { box.hidden = true; return; }
  // Simple transparent model: run share adjusted for wickets lost.
  const strength = (s) => s.runs * (1 - s.wickets * 0.04) + (s.overs ? s.runs / Math.max(s.overs, 1) * 5 : 0);
  const pa = Math.round(100 * strength(sa) / Math.max(strength(sa) + strength(sb), 1));
  box.hidden = false;
  $('win-prob-a').textContent = `${a.abbreviation || a.name} ${pa}%`;
  $('win-prob-b').textContent = `${100 - pa}% ${b.abbreviation || b.name}`;
  $('win-prob-fill').style.width = `${pa}%`;
}

/* ---------- chat ---------- */
function renderChat(messages) {
  $('chat-empty').hidden = messages.length > 0;
  $('chat-list').innerHTML = messages.map((m) => `
    <div class="chat-msg"><strong>${esc(m.userName)}</strong> <span>${esc(m.text)}</span>
    <time>${new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></div>`).join('');
  $('chat-list').scrollTop = $('chat-list').scrollHeight;
}

async function loadChat() {
  const match = selected();
  if (!match) return;
  try {
    const data = await api(`/api/matches/${match.id}/chat?limit=50`);
    renderChat(data.messages);
  } catch { /* chat is best-effort */ }
}

$('chat-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const match = selected();
  const text = $('chat-input').value.trim();
  if (!match || !text) return;
  if (!state.token) { openAuth('login'); $('chat-message').textContent = 'Log in to join the chat.'; return; }
  try {
    await api(`/api/matches/${match.id}/chat`, { method: 'POST', body: JSON.stringify({ text }) });
    $('chat-input').value = '';
    $('chat-message').textContent = '';
    loadChat();
  } catch (err) {
    $('chat-message').textContent = err.status === 422
      ? 'That message was blocked by moderation. Keep it friendly.'
      : err.status === 429 ? 'Slow down — max 5 messages per 10 seconds.' : err.message;
  }
});



/* ---------- live scorecard ---------- */
async function loadScorecard() {
  const match = selected();
  if (!match) return;
  try {
    const { scorecard } = await api(`/api/live-matches/${match.id}/scorecard`);
    renderCommentary(scorecard);
    $('scorecard-context').textContent = [scorecard.status, scorecard.toss, scorecard.venue]
      .filter(Boolean).join(' · ');
    if (!scorecard.innings.length) {
      $('scorecard-body').innerHTML = '<p class="empty">Scorecard not available yet for this match.</p>';
      return;
    }
    $('scorecard-body').innerHTML = scorecard.innings.map((inn) => `
      <div class="innings-head"><h3>${esc(inn.battingTeam)} innings</h3>
        <strong>${esc(inn.total)}${inn.overs ? ` (${esc(inn.overs)} ov)` : ''}</strong></div>
      <table class="scorecard-table" aria-label="${esc(inn.battingTeam)} batting">
        <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead>
        <tbody>${inn.batting.map((b) => `<tr>
          <td>${esc(b.name)}${b.active ? ' *' : ''}<span class="dismissal">${esc(b.dismissal)}</span></td>
          <td><strong>${b.runs ?? ''}</strong></td><td>${b.balls ?? ''}</td>
          <td>${b.fours ?? ''}</td><td>${b.sixes ?? ''}</td><td>${esc(b.strikeRate)}</td></tr>`).join('')}
        </tbody></table>
      <p class="muted">Extras ${esc(inn.extras.total)} (b ${esc(inn.extras.byes)}, lb ${esc(inn.extras.legByes)}, nb ${esc(inn.extras.noBalls)}, w ${esc(inn.extras.wides)})</p>
      ${inn.fallOfWickets.length ? `<p class="fow">Fall of wickets: ${inn.fallOfWickets.map((f) => `${esc(f.score)} (${esc(f.batter)}, ${f.over} ov)`).join(' · ')}</p>` : ''}
      <table class="scorecard-table" aria-label="${esc(inn.bowlingTeam)} bowling">
        <thead><tr><th>Bowler</th><th>O</th><th>M</th><th>R</th><th>W</th><th>Econ</th></tr></thead>
        <tbody>${inn.bowling.map((b) => `<tr>
          <td>${esc(b.name)}</td><td>${esc(b.overs)}</td><td>${b.maidens ?? ''}</td>
          <td>${b.runs ?? ''}</td><td><strong>${b.wickets ?? ''}</strong></td><td>${esc(b.economy)}</td></tr>`).join('')}
        </tbody></table>`).join('');
  } catch {
    $('scorecard-context').textContent = 'Scorecard unavailable right now — it refreshes automatically.';
  }
}


/* ---------- grounded live commentary (from scorecard diffs/state) ---------- */
function commentaryLines(scorecard) {
  const lines = [];
  if (scorecard.toss) lines.push(`Toss: ${scorecard.toss}.`);
  for (const inn of scorecard.innings) {
    lines.push(`${inn.battingTeam} innings: ${inn.total}${inn.overs ? ` in ${inn.overs} overs` : ''}.`);
    const top = [...inn.batting].sort((a, b) => (b.runs || 0) - (a.runs || 0))[0];
    if (top && top.runs >= 50) {
      lines.push(`${top.name} leads the scoring with ${top.runs} off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes).`);
    }
    const active = inn.batting.filter((b) => b.active);
    for (const batter of active) {
      lines.push(`${batter.name} is at the crease on ${batter.runs} (${batter.balls}).`);
    }
    const lastWicket = inn.fallOfWickets[inn.fallOfWickets.length - 1];
    if (lastWicket) {
      lines.push(`Last wicket: ${lastWicket.batter} fell at ${lastWicket.score} in over ${lastWicket.over}.`);
    }
    const topBowler = [...inn.bowling].sort((a, b) => (b.wickets || 0) - (a.wickets || 0))[0];
    if (topBowler && topBowler.wickets > 0) {
      lines.push(`${topBowler.name} has ${topBowler.wickets} wicket${topBowler.wickets === 1 ? '' : 's'} for ${topBowler.runs} in ${topBowler.overs} overs.`);
    }
  }
  if (scorecard.status) lines.push(scorecard.status);
  return lines.reverse();
}

function renderCommentary(scorecard) {
  const lines = commentaryLines(scorecard);
  $('commentary-feed').innerHTML = lines.length
    ? lines.map((line) => `<li><p>${esc(line)}</p></li>`).join('')
    : '<li><p>Commentary will appear once the match is under way.</p></li>';
}

/* ---------- predictions ---------- */
async function loadPredictions() {
  const match = selected();
  if (!match) return;
  try {
    const data = await api(`/api/live-matches/${match.id}/predictions`);
    $('predict-empty').hidden = data.predictions.length > 0;
    const counts = {};
    for (const x of data.predictions) counts[x.team] = (counts[x.team] || 0) + 1;
    const total = data.predictions.length || 1;
    $('predict-list').innerHTML = Object.entries(counts).map(([team, count]) => `
      <li><strong>${esc(team)}</strong> — ${count} pick${count === 1 ? '' : 's'} (${Math.round(100 * count / total)}%)
      <div class="poll-bar"><div class="poll-fill" style="width:${100 * count / total}%"></div></div></li>`).join('')
      + data.predictions.map((x) => `
      <li>${esc(x.userName)} picked <strong>${esc(x.team)}</strong>
      ${x.status === 'scored' ? `· ${x.points} pts` : '· pending'}</li>`).join('');
    for (const btn of document.querySelectorAll('[data-predict-team]')) {
      btn.classList.toggle('selected', Boolean(data.mine && data.mine.team === btn.dataset.predictTeam));
    }
  } catch { /* best-effort */ }
}

async function predict(team) {
  const match = selected();
  if (!match) return;
  if (!state.token) { openAuth('login'); $('predict-message').textContent = 'Log in to make a prediction.'; return; }
  try {
    await api(`/api/live-matches/${match.id}/predictions`, {
      method: 'POST', body: JSON.stringify({ team }),
    });
    $('predict-message').textContent = `Prediction saved: ${team} to win.`;
    loadPredictions();
  } catch (err) {
    $('predict-message').textContent = err.message;
  }
}

/* ---------- ask ---------- */
async function ask(question) {
  const match = selected();
  if (!match || !question) return;
  $('ask-answer').hidden = false;
  $('ask-answer').textContent = 'Thinking…';
  try {
    const data = await api(`/api/live-matches/${match.id}/ask`, {
      method: 'POST', body: JSON.stringify({ question }),
    });
    $('ask-answer').textContent = data.answer;
  } catch (err) {
    $('ask-answer').textContent = err.message;
  }
}

$('ask-form').addEventListener('submit', (event) => {
  event.preventDefault();
  ask($('ask-input').value.trim());
});
for (const chip of document.querySelectorAll('[data-question]')) {
  chip.addEventListener('click', () => ask(chip.dataset.question));
}

/* ---------- tabs ---------- */
for (const tab of document.querySelectorAll('[role="tab"]')) {
  tab.addEventListener('click', () => {
    for (const other of document.querySelectorAll('[role="tab"]')) {
      other.setAttribute('aria-selected', String(other === tab));
      $(other.getAttribute('aria-controls')).classList.toggle('active', other === tab);
    }
    if (tab.id === 'tab-chat') loadChat();
    if (tab.id === 'tab-predict') loadPredictions();
    if (tab.id === 'tab-scorecard' || tab.id === 'tab-commentary') loadScorecard();
  });
}

/* ---------- auth ---------- */
function renderAuthButton() {
  $('auth-btn').textContent = state.user ? `${state.user.name} · Log out` : 'Log in';
}

function openAuth(mode) {
  state.authMode = mode;
  $('auth-title').textContent = mode === 'login' ? 'Log in' : 'Sign up';
  $('auth-submit').textContent = mode === 'login' ? 'Log in' : 'Sign up';
  $('auth-toggle').textContent = mode === 'login' ? 'Need an account? Sign up' : 'Already have an account? Log in';
  $('name-label').hidden = mode === 'login';
  $('auth-error').textContent = '';
  $('auth-dialog').showModal();
}

$('auth-btn').addEventListener('click', () => {
  if (state.user) {
    state.user = null;
    state.token = null;
    localStorage.removeItem('krikbuzz:token');
    renderAuthButton();
  } else openAuth('login');
});
$('auth-toggle').addEventListener('click', () => openAuth(state.authMode === 'login' ? 'signup' : 'login'));
$('auth-cancel').addEventListener('click', () => $('auth-dialog').close());
$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const body = {
    email: $('auth-email').value.trim(),
    password: $('auth-password').value,
    ...(state.authMode === 'signup' ? { name: $('auth-name').value.trim() } : {}),
  };
  try {
    const data = await api(`/api/auth/${state.authMode}`, { method: 'POST', body: JSON.stringify(body) });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('krikbuzz:token', data.token);
    $('auth-dialog').close();
    renderAuthButton();
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
});

/* ---------- boot ---------- */
$('retry-btn').addEventListener('click', loadMatches);
$('refresh-btn').addEventListener('click', async () => {
  $('countdown').textContent = 'Refreshing…';
  await loadMatches();
  loadScorecard();
  state.nextRefreshAt = Date.now() + 60000;
});
$('fav-btn').addEventListener('click', () => {
  const match = selected();
  if (!match) return;
  if (state.favourites.has(match.id)) state.favourites.delete(match.id);
  else state.favourites.add(match.id);
  localStorage.setItem('krikbuzz:favourites', JSON.stringify([...state.favourites]));
  renderScore();
  renderList();
});
for (const chip of document.querySelectorAll('.filter-chip')) {
  chip.addEventListener('click', () => {
    state.filter = chip.dataset.filter;
    for (const other of document.querySelectorAll('.filter-chip')) {
      other.setAttribute('aria-pressed', String(other === chip));
    }
    renderList();
  });
}
$('match-search').addEventListener('input', (event) => {
  state.search = event.target.value.trim().toLowerCase();
  renderList();
});
setInterval(() => {
  const seconds = Math.max(0, Math.round((state.nextRefreshAt - Date.now()) / 1000));
  $('countdown').textContent = `Auto-refresh in ${seconds}s`;
}, 1000);
window.addEventListener('offline', () => { $('offline-banner').hidden = false; });
window.addEventListener('online', () => { $('offline-banner').hidden = true; loadMatches(); });

(async () => {
  if (state.token) {
    try { state.user = (await api('/api/auth/me')).user; } catch { state.token = null; }
  }
  renderAuthButton();
  await loadMatches();
  loadChat();
  loadPredictions();
  loadScorecard();
  setInterval(async () => { await loadMatches(); loadScorecard(); state.nextRefreshAt = Date.now() + 60000; }, 60000);
  setInterval(loadChat, 30000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
