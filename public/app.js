'use strict';

const MATCH_ID = 'demo';
const $ = (id) => document.getElementById(id);

const state = {
  match: null,
  balls: new Map(), // seq -> ball
  chat: new Map(), // id -> message
  leaderboard: [],
  myPredictions: [],
  lastSeq: Number(localStorage.getItem('krikbuzz:lastSeq') || 0),
  token: localStorage.getItem('krikbuzz:token') || null,
  user: JSON.parse(localStorage.getItem('krikbuzz:user') || 'null'),
  socket: null,
  reconnectDelay: 1000,
  replayCount: 0,
  notifyWickets: localStorage.getItem('krikbuzz:notifyWickets') === 'true',
  authMode: 'login',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

function showError(message) {
  $('error-text').textContent = message;
  $('error-banner').hidden = false;
}
function clearError() { $('error-banner').hidden = true; }

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

/* ---------- rendering ---------- */

function chipClass(ball) {
  if (ball.wicket) return 'ball-chip wicket';
  if (ball.batRuns === 4 || ball.batRuns === 6) return 'ball-chip boundary';
  if (ball.extraType) return 'ball-chip extra';
  return 'ball-chip';
}

function renderScore() {
  const match = state.match;
  if (!match) return;
  $('score-loading').hidden = true;
  $('score-content').hidden = false;
  const badge = $('live-badge');
  badge.textContent = match.status === 'live' ? '● LIVE'
    : match.status === 'innings_break' ? 'INNINGS BREAK' : 'MATCH COMPLETE';
  badge.className = `live-badge${match.status === 'innings_break' ? ' break' : match.status === 'complete' ? ' complete' : ''}`;
  $('innings-label').textContent = `Innings ${match.innings} · ${match.battingTeam} batting`;
  $('cycle-label').textContent = `Match #${match.cycle}`;
  $('batting-team').textContent = match.battingTeam;
  $('score').textContent = `${match.score}/${match.wickets}`;
  $('overs').textContent = `(${match.overs} ov)`;
  $('crr').textContent = match.runRate.toFixed(2);
  $('rrr-row').hidden = match.requiredRunRate === null;
  if (match.requiredRunRate !== null) $('rrr').textContent = match.requiredRunRate.toFixed(2);
  $('equation').textContent = match.status === 'complete'
    ? ''
    : match.innings === 2 && match.target
      ? `${match.battingTeam} need ${match.runsNeeded} off ${match.ballsRemaining} balls`
      : match.status === 'innings_break'
        ? `${match.bowlingTeam} need ${match.target} to win`
        : `Projected pace: ${match.runRate.toFixed(2)} runs per over`;
  $('result-line').hidden = !match.result;
  $('result-line').textContent = match.result || '';
  $('striker').innerHTML = `<strong>${escapeHtml(match.striker.name)}*</strong> ${match.striker.runs} (${match.striker.balls})`;
  $('non-striker').innerHTML = `${escapeHtml(match.nonStriker.name)} ${match.nonStriker.runs} (${match.nonStriker.balls})`;
  $('bowler').innerHTML = `<strong>${escapeHtml(match.bowler.name)}</strong> ${match.bowler.wickets}/${match.bowler.runs} (${match.bowler.overs} ov)`;
  $('this-over-label').textContent = match.overStarted
    ? `Over ${match.currentOver} · ${match.overRuns} runs so far`
    : `Over ${match.currentOver} coming up`;
  $('recent-balls').innerHTML = match.recentBallLabels.length
    ? match.recentBallLabels.map((label) => {
      const cls = label === 'W' ? 'ball-chip wicket'
        : label === '4' || label === '6' ? 'ball-chip boundary'
          : label.includes('wd') || label.includes('nb') ? 'ball-chip extra' : 'ball-chip';
      return `<span class="${cls}">${escapeHtml(label)}</span>`;
    }).join('')
    : '<span class="muted">No balls yet this over</span>';
  const summary = match.inningsSummary;
  $('summary-box').hidden = !summary;
  if (summary) {
    $('summary-title').textContent = `Innings ${summary.innings} summary — ${summary.team} ${summary.score}/${summary.wickets} (${summary.overs} ov)`;
    $('summary-highlights').innerHTML = summary.highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join('');
  }
  $('score-live-region').textContent = `${match.battingTeam} ${match.score} for ${match.wickets} after ${match.overs} overs.`;
  $('admin-controls').hidden = state.user?.role !== 'admin';
  localStorage.setItem('krikbuzz:lastScorecard', JSON.stringify(match));
  renderPredictionPanel();
}

function renderFeed() {
  const balls = [...state.balls.values()].sort((a, b) => b.seq - a.seq).slice(0, 60);
  $('feed-empty').hidden = balls.length > 0;
  $('feed').innerHTML = balls.map((ball) => `
    <li>
      <div class="meta">
        <span class="${chipClass(ball)}">${escapeHtml(ball.label)}</span>
        <div>${ball.over - 1}.${ball.ballInOver}</div>
        <div>${ball.score}/${ball.wickets}</div>
      </div>
      <div>
        <p>${escapeHtml(ball.commentary || '')}</p>
        <p class="who">${escapeHtml(ball.bowler)} to ${escapeHtml(ball.batter)} · seq ${ball.seq}</p>
      </div>
    </li>`).join('');
}

function renderLeaderboard() {
  $('leaderboard-empty').hidden = state.leaderboard.length > 0;
  $('leaderboard').innerHTML = state.leaderboard.map((row) => `
    <li class="${state.user && row.userId === state.user.id ? 'me' : ''}">
      ${escapeHtml(row.name)}
      <span class="muted">(${row.correct} exact · ${row.predictions} scored${row.pendingPredictions ? ` · ${row.pendingPredictions} pending` : ''})</span>
      <span class="points">${row.points} pts</span>
    </li>`).join('');
}

function renderPredictionPanel() {
  const match = state.match;
  if (!match) return;
  const next = match.nextPrediction;
  const mine = next
    ? state.myPredictions.find((p) => p.innings === next.innings && p.over === next.over && p.status === 'pending')
    : null;
  $('prediction-status').textContent = !next
    ? 'No upcoming over to predict right now — the next match starts in a few seconds.'
    : mine
      ? `Your prediction for over ${next.over} (innings ${next.innings}): ${mine.bucket} runs. Locked in — good luck!`
      : `Predict runs in over ${next.over} of innings ${next.innings}. It locks the moment that over starts.`;
  document.querySelectorAll('.bucket').forEach((button) => {
    button.disabled = !next || Boolean(mine);
    button.classList.toggle('selected', Boolean(mine && mine.bucket === button.dataset.bucket));
    button.setAttribute('aria-pressed', mine && mine.bucket === button.dataset.bucket ? 'true' : 'false');
  });
  const scored = state.myPredictions.filter((p) => p.status !== 'pending').slice(-5).reverse();
  $('my-predictions').innerHTML = scored.length
    ? `<h3>Your recent predictions</h3>${scored.map((p) => `
      <div class="my-prediction">Innings ${p.innings}, over ${p.over}: predicted <strong>${escapeHtml(p.bucket)}</strong>
      ${p.status === 'void' ? '· void (over never happened)' : `· actual ${p.actualRuns} runs · <strong>${p.points} pts</strong>`}</div>`).join('')}`
    : '';
}

function renderChat() {
  const messages = [...state.chat.values()]
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(-80);
  $('chat-empty').hidden = messages.length > 0;
  const list = $('chat-list');
  const wasNearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  list.innerHTML = messages.map((m) => `
    <div class="chat-msg"><strong>${escapeHtml(m.userName)}</strong>
    <time>${new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
    <div>${escapeHtml(m.text)}</div></div>`).join('');
  if (wasNearBottom) list.scrollTop = list.scrollHeight;
}

function renderAuth() {
  $('auth-btn').textContent = state.user ? `${state.user.name} · Log out` : 'Log in';
  renderScore();
  renderLeaderboard();
}

/* ---------- data flow ---------- */

function applyBall(ball, match) {
  const isNew = ball.seq > state.lastSeq;
  state.balls.set(ball.seq, ball);
  if (state.balls.size > 120) {
    const oldest = [...state.balls.keys()].sort((a, b) => a - b).slice(0, state.balls.size - 120);
    oldest.forEach((seq) => state.balls.delete(seq));
  }
  if (isNew) {
    state.lastSeq = ball.seq;
    localStorage.setItem('krikbuzz:lastSeq', String(state.lastSeq));
  }
  if (match && ball.seq >= state.lastSeq) state.match = match;
  renderScore();
  renderFeed();
  return isNew;
}

function applySnapshot(event) {
  state.match = event.match;
  if (event.lastSeq > state.lastSeq) {
    state.lastSeq = event.lastSeq;
    localStorage.setItem('krikbuzz:lastSeq', String(state.lastSeq));
  }
  (event.recentBalls || []).forEach((ball) => state.balls.set(ball.seq, ball));
  (event.recentChat || []).forEach((m) => state.chat.set(m.id, m));
  if (event.leaderboard) state.leaderboard = event.leaderboard;
  renderScore();
  renderFeed();
  renderChat();
  renderLeaderboard();
  if (state.replayCount > 0) {
    toast(`Caught up — replayed ${state.replayCount} missed ball${state.replayCount === 1 ? '' : 's'}.`);
    state.replayCount = 0;
  }
  refreshMyPredictions();
}

async function refreshMyPredictions() {
  if (!state.token) { state.myPredictions = []; renderPredictionPanel(); return; }
  try {
    const data = await api(`/api/matches/${MATCH_ID}/predictions`);
    state.myPredictions = data.predictions;
    renderPredictionPanel();
  } catch { /* prediction panel simply stays as-is */ }
}

function setConnection(status, text) {
  const el = $('connection');
  el.className = `connection ${status}`;
  $('connection-text').textContent = text;
}

function connectSocket() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const since = state.lastSeq > 0 ? `&since=${state.lastSeq}` : '';
  const socket = new WebSocket(`${protocol}//${location.host}/ws?matchId=${MATCH_ID}${since}`);
  state.socket = socket;
  state.replayCount = 0;

  socket.addEventListener('open', () => {
    state.reconnectDelay = 1000;
    setConnection('online', 'Live');
    clearError();
  });
  socket.addEventListener('message', (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === 'ball') {
      const wasReplay = data.replay && data.seq > state.lastSeq;
      const isNew = applyBall(data.ball, data.match);
      if (wasReplay && isNew) state.replayCount += 1;
      if (isNew && !data.replay && data.ball.wicket) maybeNotifyWicket(data.ball);
    } else if (data.type === 'snapshot') {
      applySnapshot(data);
    } else if (data.type === 'chat') {
      state.chat.set(data.message.id, data.message);
      renderChat();
    } else if (data.type === 'commentary') {
      const existing = state.balls.get(data.seq);
      if (existing) { existing.commentary = data.commentary; renderFeed(); }
    } else if (data.type === 'leaderboard') {
      state.leaderboard = data.leaderboard;
      renderLeaderboard();
      refreshMyPredictions();
    } else if (data.type === 'innings_summary') {
      if (data.match) state.match = data.match;
      renderScore();
      toast(`Innings ${data.summary.innings} complete: ${data.summary.team} ${data.summary.score}/${data.summary.wickets}`);
    }
  });
  socket.addEventListener('close', () => {
    setConnection('offline', 'Reconnecting…');
    setTimeout(connectSocket, state.reconnectDelay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 15000);
  });
  socket.addEventListener('error', () => socket.close());
}

function maybeNotifyWicket(ball) {
  if (!state.notifyWickets || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification('Wicket!', {
      body: `${ball.batter} is ${ball.dismissal} off ${ball.bowler}. ${ball.battingTeam} ${ball.score}/${ball.wickets}.`,
      icon: '/icon.svg',
      tag: `wicket-${ball.seq}`,
    });
  } catch { /* notifications are best-effort */ }
}

/* ---------- interactions ---------- */

document.querySelectorAll('.tabs [role="tab"]').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tabs [role="tab"]').forEach((t) => t.setAttribute('aria-selected', 'false'));
    tab.setAttribute('aria-selected', 'true');
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.remove('active'));
    $(tab.getAttribute('aria-controls')).classList.add('active');
  });
});
$('panel-live').classList.add('active');

function requireLogin(action) {
  if (state.user) return true;
  toast(`Log in to ${action}.`);
  openAuth('login');
  return false;
}

document.querySelectorAll('.bucket').forEach((button) => {
  button.addEventListener('click', async () => {
    if (!requireLogin('make a prediction')) return;
    const next = state.match?.nextPrediction;
    if (!next) return;
    button.disabled = true;
    try {
      await api(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ innings: next.innings, over: next.over, bucket: button.dataset.bucket }),
      });
      $('prediction-message').textContent = `Locked in: ${button.dataset.bucket} runs for over ${next.over}.`;
      await refreshMyPredictions();
      const data = await api(`/api/matches/${MATCH_ID}/leaderboard`);
      state.leaderboard = data.leaderboard;
      renderLeaderboard();
    } catch (err) {
      $('prediction-message').textContent = err.message;
      renderPredictionPanel();
    }
  });
});

$('chat-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!requireLogin('join the chat')) return;
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  try {
    const data = await api(`/api/matches/${MATCH_ID}/chat`, {
      method: 'POST', body: JSON.stringify({ text }),
    });
    state.chat.set(data.message.id, data.message);
    renderChat();
    input.value = '';
    $('chat-message').textContent = '';
  } catch (err) {
    $('chat-message').textContent = err.status === 422
      ? 'That message was blocked by moderation. Keep it about the cricket.'
      : err.status === 429
        ? 'Slow down — 5 messages per 10 seconds.'
        : err.message;
  }
});

async function ask(question, speak = false) {
  const answerEl = $('ask-answer');
  answerEl.hidden = false;
  answerEl.textContent = 'Checking the stored match data…';
  try {
    const data = await api(`/api/matches/${MATCH_ID}/ask`, {
      method: 'POST', body: JSON.stringify({ question }),
    });
    answerEl.textContent = data.answer;
    if (speak && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(data.answer));
    }
  } catch (err) {
    answerEl.textContent = err.message;
  }
}

$('ask-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const question = $('ask-input').value.trim();
  if (question) ask(question);
});
document.querySelectorAll('[data-question]').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('ask-input').value = chip.dataset.question;
    ask(chip.dataset.question);
  });
});

$('voice-btn').addEventListener('click', () => {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    toast('Voice input is not supported in this browser — type your question instead.');
    return;
  }
  const recognition = new Recognition();
  recognition.lang = 'en-IN';
  recognition.interimResults = false;
  toast('Listening… ask about the match.');
  recognition.addEventListener('result', (event) => {
    const question = event.results[0][0].transcript;
    $('ask-input').value = question;
    ask(question, true);
  });
  recognition.addEventListener('error', () => toast('Could not hear that — try again.'));
  recognition.start();
});

$('notify-btn').addEventListener('click', async () => {
  if (!('Notification' in window)) {
    toast('Notifications are not supported in this browser.');
    return;
  }
  if (!state.notifyWickets) {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      toast('Notification permission was not granted.');
      return;
    }
    state.notifyWickets = true;
    toast('Wicket alerts on.');
  } else {
    state.notifyWickets = false;
    toast('Wicket alerts off.');
  }
  localStorage.setItem('krikbuzz:notifyWickets', String(state.notifyWickets));
  $('notify-btn').setAttribute('aria-pressed', String(state.notifyWickets));
});

/* ---------- auth ---------- */

function openAuth(mode) {
  state.authMode = mode;
  $('auth-title').textContent = mode === 'login' ? 'Log in' : 'Sign up';
  $('auth-submit').textContent = mode === 'login' ? 'Log in' : 'Sign up';
  $('name-label').hidden = mode === 'login';
  $('auth-toggle').textContent = mode === 'login' ? 'Need an account? Sign up' : 'Already have an account? Log in';
  $('auth-error').textContent = '';
  $('auth-dialog').showModal();
}

$('auth-btn').addEventListener('click', () => {
  if (state.user) {
    state.user = null;
    state.token = null;
    state.myPredictions = [];
    localStorage.removeItem('krikbuzz:token');
    localStorage.removeItem('krikbuzz:user');
    renderAuth();
    toast('Logged out.');
  } else {
    openAuth('login');
  }
});
$('auth-toggle').addEventListener('click', () => openAuth(state.authMode === 'login' ? 'signup' : 'login'));
$('auth-cancel').addEventListener('click', () => $('auth-dialog').close());
$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = $('auth-email').value.trim();
  const password = $('auth-password').value;
  const name = $('auth-name').value.trim();
  try {
    const data = await api(`/api/auth/${state.authMode}`, {
      method: 'POST',
      body: JSON.stringify(state.authMode === 'signup' ? { email, password, name } : { email, password }),
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('krikbuzz:token', data.token);
    localStorage.setItem('krikbuzz:user', JSON.stringify(data.user));
    $('auth-dialog').close();
    renderAuth();
    refreshMyPredictions();
    toast(`Welcome, ${data.user.name}!`);
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
});

document.querySelectorAll('[data-admin]').forEach((button) => {
  button.addEventListener('click', async () => {
    const action = button.dataset.admin;
    try {
      await api(`/api/matches/${MATCH_ID}/simulate`, {
        method: 'POST',
        body: JSON.stringify(action === 'ball' ? {} : { action }),
      });
      toast(`Admin action done: ${action}.`);
    } catch (err) {
      toast(err.message);
    }
  });
});

$('retry-btn').addEventListener('click', () => {
  clearError();
  boot();
});

window.addEventListener('online', () => { $('offline-banner').hidden = true; });
window.addEventListener('offline', () => {
  $('offline-banner').hidden = false;
  setConnection('offline', 'Offline');
});

/* ---------- boot ---------- */

async function boot() {
  $('notify-btn').setAttribute('aria-pressed', String(state.notifyWickets));
  // Offline-first paint: last saved scorecard, then live data replaces it.
  const cached = localStorage.getItem('krikbuzz:lastScorecard');
  if (cached && !state.match) {
    try { state.match = JSON.parse(cached); renderScore(); } catch { /* ignore bad cache */ }
  }
  renderAuth();
  try {
    const data = await api(`/api/matches/${MATCH_ID}`);
    state.match = data.match;
    if (data.match.lastSeq < state.lastSeq) {
      // Server database was reset; sequence numbers restarted.
      state.lastSeq = 0;
      state.balls.clear();
      localStorage.setItem('krikbuzz:lastSeq', '0');
    }
    (data.recentBalls || []).forEach((ball) => state.balls.set(ball.seq, ball));
    state.leaderboard = data.leaderboard || [];
    renderScore();
    renderFeed();
    renderLeaderboard();
    const chat = await api(`/api/matches/${MATCH_ID}/chat?limit=50`);
    chat.messages.forEach((m) => state.chat.set(m.id, m));
    renderChat();
    refreshMyPredictions();
  } catch (err) {
    if (!state.match) showError('Could not load the match. Check your connection and retry.');
    else $('offline-banner').hidden = false;
  }
  if (!state.socket || state.socket.readyState > WebSocket.OPEN) connectSocket();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

boot();
