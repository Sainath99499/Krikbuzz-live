import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';

let instance;
let base;
let fanToken;
let fan2Token;
let adminToken;
let lastSeq = 0;

async function req(path, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

function connectWs(query = '') {
  return new WebSocket(`${base.replace('http', 'ws')}/ws?matchId=demo${query}`);
}

function waitForMessage(ws, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for WS message')), timeoutMs);
    const onMessage = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(msg);
      }
    };
    ws.on('message', onMessage);
  });
}

async function simulate(body) {
  const { status, data } = await req('/api/matches/demo/simulate', {
    method: 'POST', token: adminToken, body,
  });
  assert.equal(status, 200, JSON.stringify(data));
  lastSeq = data.ball.seq;
  return data;
}

before(async () => {
  instance = createApp({
    dbPath: ':memory:',
    simulator: false,
    seedInitialBall: false,
    jwtSecret: 'test-secret',
    adminEmail: 'admin@test.local',
    adminPassword: 'Admin@123',
  });
  const port = await instance.listen(0);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await instance.close();
});

test('GET /api/health', async () => {
  const { status, data } = await req('/api/health');
  assert.equal(status, 200);
  assert.deepEqual(data, { status: 'ok' });
});

test('auth: signup forces fan role, duplicate rejected, login works', async () => {
  const signup = await req('/api/auth/signup', {
    method: 'POST',
    body: { email: 'fan@test.local', password: 'secret1', name: 'Fan One', role: 'admin' },
  });
  assert.equal(signup.status, 201);
  assert.ok(signup.data.token);
  assert.equal(signup.data.user.role, 'fan'); // client-supplied role ignored
  fanToken = signup.data.token;

  const duplicate = await req('/api/auth/signup', {
    method: 'POST',
    body: { email: 'fan@test.local', password: 'secret1', name: 'Copy' },
  });
  assert.equal(duplicate.status, 409);

  const badLogin = await req('/api/auth/login', {
    method: 'POST', body: { email: 'fan@test.local', password: 'wrong-password' },
  });
  assert.equal(badLogin.status, 401);

  const login = await req('/api/auth/login', {
    method: 'POST', body: { email: 'fan@test.local', password: 'secret1' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.email, 'fan@test.local');

  const fan2 = await req('/api/auth/signup', {
    method: 'POST', body: { email: 'fan2@test.local', password: 'secret1', name: 'Fan Two' },
  });
  fan2Token = fan2.data.token;

  const admin = await req('/api/auth/login', {
    method: 'POST', body: { email: 'admin@test.local', password: 'Admin@123' },
  });
  assert.equal(admin.status, 200);
  assert.equal(admin.data.user.role, 'admin');
  adminToken = admin.data.token;
});

test('matches list contains the always-live demo match', async () => {
  const { status, data } = await req('/api/matches');
  assert.equal(status, 200);
  const demo = data.matches.find((m) => m.id === 'demo');
  assert.ok(demo);
  assert.equal(demo.status, 'live');
  assert.deepEqual(demo.nextPrediction, { innings: 1, over: 1 });
});

test('predictions: auth, validation, one per over, locking', async () => {
  const unauth = await req('/api/matches/demo/predictions', {
    method: 'POST', body: { innings: 1, over: 1, bucket: '6-10' },
  });
  assert.equal(unauth.status, 401);

  const invalid = await req('/api/matches/demo/predictions', {
    method: 'POST', token: fanToken, body: { innings: 1, over: 1, bucket: '20+' },
  });
  assert.equal(invalid.status, 400);

  const ok = await req('/api/matches/demo/predictions', {
    method: 'POST', token: fanToken, body: { innings: 1, over: 1, bucket: '6-10' },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.prediction.status, 'pending');

  const duplicate = await req('/api/matches/demo/predictions', {
    method: 'POST', token: fanToken, body: { innings: 1, over: 1, bucket: '0-5' },
  });
  assert.equal(duplicate.status, 409);
});

test('simulate is admin-only; scoreboard stays correct through extras', async () => {
  const unauth = await req('/api/matches/demo/simulate', { method: 'POST', body: {} });
  assert.equal(unauth.status, 401);
  const fanAttempt = await req('/api/matches/demo/simulate', {
    method: 'POST', token: fanToken, body: {},
  });
  assert.equal(fanAttempt.status, 403);

  // Over 1: 4, 1, 0, 2, wide, 1, 0  => 9 runs, 6 legal balls, bucket 6-10.
  await simulate({ ball: { runs: 4 } });

  // Over 1 has started: a late prediction for it must be locked out.
  const locked = await req('/api/matches/demo/predictions', {
    method: 'POST', token: fan2Token, body: { innings: 1, over: 1, bucket: '6-10' },
  });
  assert.equal(locked.status, 409);

  for (const ball of [{ runs: 1 }, { runs: 0 }, { runs: 2 }, { extraType: 'wide' }, { runs: 1 }]) {
    await simulate({ ball });
  }
  const final = await simulate({ ball: { runs: 0 } });
  assert.equal(final.match.score, 9);
  assert.equal(final.match.wickets, 0);
  assert.equal(final.match.overs, '1.0');
  assert.equal(final.match.runRate, 9);
  assert.deepEqual(final.match.nextPrediction, { innings: 1, over: 2 });
  assert.ok(final.ball.commentary.length > 0);

  const { data } = await req('/api/matches/demo/balls?since=2');
  assert.deepEqual(data.balls.map((b) => b.seq), [3, 4, 5, 6, 7]);
  assert.ok(data.balls.every((b) => Number.isInteger(b.seq) && b.commentary));
});

test('exact-bucket prediction scores 10 and leads the leaderboard', async () => {
  const { status, data } = await req('/api/matches/demo/leaderboard');
  assert.equal(status, 200);
  const top = data.leaderboard[0];
  assert.equal(top.name, 'Fan One');
  assert.equal(top.points, 10);
  assert.equal(top.correct, 1);
});

test('websocket reconnect replays every missed ball in order before live balls', async () => {
  const ws = connectWs('&since=2');
  const replayed = [];
  const snapshotPromise = new Promise((resolve) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') replayed.push(msg.seq);
      if (msg.type === 'snapshot') resolve(msg);
    });
  });
  const snapshot = await snapshotPromise;
  assert.deepEqual(replayed, [3, 4, 5, 6, 7]);
  assert.equal(snapshot.lastSeq, 7);

  const livePromise = waitForMessage(ws, (m) => m.type === 'ball' && m.seq === 8);
  await simulate({ ball: { runs: 6 } });
  const live = await livePromise;
  assert.equal(live.ball.runs, 6);
  ws.close();
});

test('50 websocket clients each receive a ball within 1 second', async () => {
  const sockets = [];
  try {
    await Promise.all(Array.from({ length: 50 }, async () => {
      const ws = connectWs();
      sockets.push(ws);
      await waitForMessage(ws, (m) => m.type === 'snapshot');
    }));
    const started = Date.now();
    const receipts = sockets.map((ws) => waitForMessage(
      ws, (m) => m.type === 'ball' && m.seq === lastSeq + 1, 1000,
    ));
    await simulate({ ball: { runs: 1 } });
    const messages = await Promise.all(receipts);
    assert.equal(messages.length, 50);
    assert.ok(Date.now() - started < 1000, `fan-out took ${Date.now() - started}ms`);
  } finally {
    sockets.forEach((ws) => ws.close());
  }
});

test('chat: realtime delivery, AI moderation 422, rate limit 429', async () => {
  const ws = connectWs();
  await waitForMessage(ws, (m) => m.type === 'snapshot');
  const chatPromise = waitForMessage(ws, (m) => m.type === 'chat');
  const sent = await req('/api/matches/demo/chat', {
    method: 'POST', token: fanToken, body: { text: 'What a start to the match!' },
  });
  assert.equal(sent.status, 201);
  const delivered = await chatPromise;
  assert.equal(delivered.message.text, 'What a start to the match!');
  ws.close();

  const abusive = await req('/api/matches/demo/chat', {
    method: 'POST', token: fanToken, body: { text: 'fuck off, you idiot' },
  });
  assert.equal(abusive.status, 422);

  const chatter = await req('/api/auth/signup', {
    method: 'POST', body: { email: 'chatter@test.local', password: 'secret1', name: 'Chatter' },
  });
  for (let i = 0; i < 5; i += 1) {
    const ok = await req('/api/matches/demo/chat', {
      method: 'POST', token: chatter.data.token, body: { text: `message ${i}` },
    });
    assert.equal(ok.status, 201);
  }
  const limited = await req('/api/matches/demo/chat', {
    method: 'POST', token: chatter.data.token, body: { text: 'one too many' },
  });
  assert.equal(limited.status, 429);
});

test('ask the match: grounded answer, refusal for unanswerable questions', async () => {
  const top = await req('/api/matches/demo/ask', {
    method: 'POST', body: { question: 'Who is the top scorer?' },
  });
  assert.equal(top.status, 200);
  assert.match(top.data.answer, /Shubman Gill/);
  assert.match(top.data.answer, /10 runs/);

  const refusal = await req('/api/matches/demo/ask', {
    method: 'POST', body: { question: 'Will it rain at the stadium tomorrow?' },
  });
  assert.match(refusal.data.answer, /can't answer/);
});

test('adjacent-bucket prediction scores 3', async () => {
  // Finish over 2 (currently 2 legal balls bowled: 6 + 1).
  await simulate({ balls: 4, ball: { runs: 0 } });
  const prediction = await req('/api/matches/demo/predictions', {
    method: 'POST', token: fan2Token, body: { innings: 1, over: 3, bucket: '0-5' },
  });
  assert.equal(prediction.status, 201);
  // Over 3 totals 7 runs: adjacent to 0-5, worth 3 points.
  await simulate({ ball: { runs: 4 } });
  await simulate({ balls: 3, ball: { runs: 1 } });
  await simulate({ balls: 2, ball: { runs: 0 } });
  const { data } = await req('/api/matches/demo/leaderboard');
  const fan2 = data.leaderboard.find((row) => row.name === 'Fan Two');
  assert.equal(fan2.points, 3);
});

test('match completes, summaries exist, and the demo loops with continuing seq', async () => {
  const beforeSeq = lastSeq;
  // From 18 legal balls: 102 singles finish innings 1 (23 + 102 = 125),
  // then 120 singles in the chase fall short of the 126 target.
  const done = await simulate({ balls: 222, ball: { runs: 1 } });
  const { data } = await req('/api/matches/demo');
  assert.equal(data.match.status, 'complete');
  assert.equal(data.match.result, 'India won by 5 runs');
  assert.equal(data.match.summaries.length, 2);
  assert.equal(data.match.summaries[0].highlights.length, 3);
  assert.ok(done.ball.seq > beforeSeq);
  // The demo loops forever: the next ball starts a new cycle, seq keeps rising.
  const next = await simulate({ ball: { runs: 2 } });
  assert.equal(next.ball.seq, done.ball.seq + 1);
  assert.equal(next.ball.cycle, 2);
  assert.equal(next.ball.innings, 1);
});
