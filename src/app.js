import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

import { openDb } from './db.js';
import {
  createInitialState, applyBall, randomOutcome, normalizeCustomOutcome,
  startSecondInnings, startNewCycle, publicMatch, MAX_OVERS,
} from './matchEngine.js';
import {
  hashPassword, verifyPassword, signToken, verifyToken, isEmail, cleanText,
  normalizeBucket, pointsForPrediction,
} from './util.js';
import { fallbackCommentary, enhanceCommentary, moderateChat, askMatch, llmConfig } from './ai.js';
import { createLiveMatches, askLiveMatch } from './liveMatches.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const INSTANCE_ID = crypto.randomUUID();

export function createApp(options = {}) {
  const dbPath = options.dbPath || process.env.DATABASE_PATH
    || path.join(__dirname, '..', 'data', 'krikbuzz.sqlite');
  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET || 'krikbuzz-dev-secret-change-me';
  const ballIntervalMs = options.ballIntervalMs ?? Number(process.env.BALL_INTERVAL_MS || 2500);
  const simulatorEnabled = options.simulator ?? (process.env.SIMULATOR_ENABLED !== 'false');
  const redisUrl = options.redisUrl ?? process.env.REDIS_URL;

  const db = openDb(dbPath);
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();
  const stateCache = new Map();
  const chatRate = new Map(); // userId:matchId -> timestamps[]
  const askRate = new Map();
  const authRate = new Map();
  let redisPublisher = null;
  let redisSubscriber = null;
  let simulatorTimer = null;
  let heartbeatTimer = null;
  const liveMatches = createLiveMatches(options.liveMatches || {});

  /* ---------- persistence helpers ---------- */

  function loadState(matchId) {
    const row = db.prepare('SELECT state_json FROM matches WHERE id = ?').get(matchId);
    if (!row) return null;
    const state = JSON.parse(row.state_json);
    stateCache.set(matchId, state);
    return state;
  }

  function saveState(state) {
    db.prepare('UPDATE matches SET state_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(state), new Date().toISOString(), state.id);
    stateCache.set(state.id, state);
  }

  function ensureDemoMatch() {
    const existing = loadState('demo');
    if (existing) return existing;
    const state = createInitialState('demo');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO matches (id, state_json, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('demo', JSON.stringify(state), now, now);
    stateCache.set('demo', state);
    return state;
  }

  function ensureAdmin() {
    if (process.env.SEED_ADMIN === 'false' && !options.adminEmail) return;
    const email = (options.adminEmail || process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase();
    const password = options.adminPassword || process.env.ADMIN_PASSWORD || 'Admin@123';
    const name = options.adminName || process.env.ADMIN_NAME || 'Match Admin';
    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (existing) {
      if (existing.role !== 'admin') {
        db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(existing.id);
      }
      return;
    }
    db.prepare('INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), email, name, hashPassword(password), 'admin', new Date().toISOString());
  }

  function getBalls(matchId, since = 0, limit = null) {
    const rows = limit
      ? db.prepare('SELECT payload_json FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(matchId, since, limit)
      : db.prepare('SELECT payload_json FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
        .all(matchId, since);
    return rows.map((r) => JSON.parse(r.payload_json));
  }

  function getRecentBalls(matchId, limit = 30) {
    const rows = db.prepare('SELECT payload_json FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT ?')
      .all(matchId, limit);
    return rows.map((r) => JSON.parse(r.payload_json)).reverse();
  }

  function getCycleBalls(matchId, cycle) {
    const rows = db.prepare('SELECT payload_json FROM balls WHERE match_id = ? AND cycle = ? ORDER BY seq ASC')
      .all(matchId, cycle);
    return rows.map((r) => JSON.parse(r.payload_json));
  }

  function getLeaderboard(matchId, cycle) {
    const rows = db.prepare(`
      SELECT u.id AS userId, u.name AS name,
        COALESCE(SUM(CASE WHEN p.status = 'scored' THEN p.points ELSE 0 END), 0) AS points,
        SUM(CASE WHEN p.status = 'scored' THEN 1 ELSE 0 END) AS predictions,
        SUM(CASE WHEN p.status = 'pending' THEN 1 ELSE 0 END) AS pendingPredictions,
        SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct,
        COUNT(p.id) AS totalPredictions
      FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ? AND p.cycle = ?
      GROUP BY u.id, u.name
      ORDER BY points DESC, correct DESC, u.name ASC
      LIMIT 100
    `).all(matchId, cycle);
    return rows.map((row, index) => ({ rank: index + 1, ...row }));
  }

  function getRecentChat(matchId, limit = 50) {
    const rows = db.prepare(`
      SELECT id, match_id AS matchId, cycle, user_id AS userId, user_name AS userName, text, created_at AS createdAt
      FROM chat_messages WHERE match_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(matchId, limit);
    return rows.reverse();
  }

  function snapshotEvent(matchId) {
    const state = stateCache.get(matchId) || loadState(matchId);
    return {
      type: 'snapshot',
      matchId,
      match: publicMatch(state),
      lastSeq: state.lastSeq,
      recentBalls: getRecentBalls(matchId, 30),
      recentChat: getRecentChat(matchId, 30),
      leaderboard: getLeaderboard(matchId, state.cycle),
    };
  }

  /* ---------- WebSocket hub ---------- */

  function sendToClient(client, payload) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (client.ws.bufferedAmount > 1_000_000) {
      // Slow consumer: drop it rather than letting one phone stall the fan-out.
      // It can reconnect with its last seq and replay everything it missed.
      client.ws.close(1013, 'slow consumer, reconnect with since=<lastSeq>');
      return;
    }
    client.ws.send(payload);
  }

  function broadcastLocal(event) {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.matchId !== event.matchId) continue;
      if (client.replaying) {
        client.queue.push({ event, payload });
      } else {
        sendToClient(client, payload);
      }
    }
  }

  function broadcast(event) {
    broadcastLocal(event);
    if (redisPublisher) {
      // Fire-and-forget: Redis carries the event to sibling instances, whose
      // hubs fan it out locally. Origin tagging prevents echo loops.
      redisPublisher.publish('krikbuzz:events', JSON.stringify({ ...event, origin: INSTANCE_ID }))
        .catch(() => {});
    }
  }

  async function initRedis() {
    if (!redisUrl) return;
    try {
      const { createClient } = await import('redis');
      redisPublisher = createClient({ url: redisUrl });
      redisSubscriber = redisPublisher.duplicate();
      redisPublisher.on('error', (err) => console.error('[redis] publisher', err.message));
      redisSubscriber.on('error', (err) => console.error('[redis] subscriber', err.message));
      await redisPublisher.connect();
      await redisSubscriber.connect();
      await redisSubscriber.subscribe('krikbuzz:events', (message) => {
        try {
          const event = JSON.parse(message);
          if (event.origin === INSTANCE_ID) return;
          delete event.origin;
          if (event.match && event.matchId) loadState(event.matchId);
          broadcastLocal(event);
        } catch { /* ignore malformed pub/sub payloads */ }
      });
      console.log('[redis] pub/sub fan-out enabled');
    } catch (err) {
      console.error('[redis] unavailable, continuing with local fan-out:', err.message);
      redisPublisher = null;
      redisSubscriber = null;
    }
  }

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const matchId = url.searchParams.get('matchId') || 'demo';
    if (!loadState(matchId)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam === null ? null : Number.parseInt(sinceParam, 10);
    wss.handleUpgrade(request, socket, head, (ws) => {
      const client = { ws, matchId, replaying: false, queue: [], alive: true };
      clients.add(client);
      ws.on('pong', () => { client.alive = true; });
      ws.on('close', () => clients.delete(client));
      ws.on('error', () => clients.delete(client));
      ws.on('message', (data) => {
        // Clients are read-only on the socket; chat/predictions go via HTTP so
        // auth, rate limits and moderation are enforced in one place.
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        } catch { /* ignore */ }
      });

      if (since === null || Number.isNaN(since)) {
        sendToClient(client, JSON.stringify(snapshotEvent(matchId)));
        return;
      }
      // Reconnect replay: every missed ball, in seq order, before any live
      // event. Live events arriving during replay are queued per client and
      // flushed afterwards (deduplicated by seq), so ordering is preserved.
      client.replaying = true;
      const missed = getBalls(matchId, since);
      let index = 0;
      let lastReplayedSeq = since;
      const sendChunk = () => {
        if (ws.readyState !== WebSocket.OPEN) { clients.delete(client); return; }
        const end = Math.min(index + 100, missed.length);
        for (; index < end; index += 1) {
          const ball = missed[index];
          lastReplayedSeq = ball.seq;
          sendToClient(client, JSON.stringify({ ...ball, type: 'ball', seq: ball.seq, matchId, ball, replay: true }));
        }
        if (index < missed.length) {
          setImmediate(sendChunk);
          return;
        }
        sendToClient(client, JSON.stringify(snapshotEvent(matchId)));
        const queued = client.queue;
        client.queue = [];
        client.replaying = false;
        for (const { event, payload } of queued) {
          if (event.type === 'ball' && event.seq <= lastReplayedSeq) continue;
          sendToClient(client, payload);
        }
      };
      sendChunk();
    });
  });

  heartbeatTimer = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) { client.ws.terminate(); clients.delete(client); continue; }
      client.alive = false;
      try { client.ws.ping(); } catch { clients.delete(client); }
    }
  }, 30000);
  heartbeatTimer.unref?.();

  /* ---------- commentary enhancement queue (never blocks the feed) ---------- */

  const commentaryQueue = [];
  let commentaryActive = 0;
  function queueCommentaryEnhancement(ball) {
    if (!llmConfig() || commentaryQueue.length > 50) return;
    commentaryQueue.push(ball);
    pumpCommentaryQueue();
  }
  function pumpCommentaryQueue() {
    while (commentaryActive < 2 && commentaryQueue.length) {
      const ball = commentaryQueue.shift();
      commentaryActive += 1;
      enhanceCommentary(ball)
        .then((commentary) => {
          if (!commentary) return;
          const row = db.prepare('SELECT payload_json FROM balls WHERE match_id = ? AND seq = ?')
            .get(ball.matchId, ball.seq);
          if (!row) return;
          const stored = JSON.parse(row.payload_json);
          stored.commentary = commentary;
          stored.commentarySource = 'llm';
          db.prepare('UPDATE balls SET payload_json = ? WHERE match_id = ? AND seq = ?')
            .run(JSON.stringify(stored), ball.matchId, ball.seq);
          broadcast({ type: 'commentary', matchId: ball.matchId, seq: ball.seq, commentary, ball: stored });
        })
        .catch(() => {})
        .finally(() => { commentaryActive -= 1; pumpCommentaryQueue(); });
    }
  }

  /* ---------- ball generation ---------- */

  function scoreCompletedOver(state, completedOver) {
    if (!completedOver) return;
    const pending = db.prepare(`
      SELECT id, bucket FROM predictions
      WHERE match_id = ? AND cycle = ? AND innings = ? AND over_number = ? AND status = 'pending'
    `).all(state.id, state.cycle, completedOver.innings, completedOver.over);
    const update = db.prepare(`
      UPDATE predictions SET points = ?, actual_runs = ?, status = 'scored', scored_at = ? WHERE id = ?
    `);
    const now = new Date().toISOString();
    for (const prediction of pending) {
      update.run(pointsForPrediction(prediction.bucket, completedOver.runs), completedOver.runs, now, prediction.id);
    }
  }

  function voidPendingPredictions(state, innings = null) {
    if (innings === null) {
      db.prepare("UPDATE predictions SET status = 'void', points = 0, scored_at = ? WHERE match_id = ? AND cycle = ? AND status = 'pending'")
        .run(new Date().toISOString(), state.id, state.cycle);
    } else {
      db.prepare("UPDATE predictions SET status = 'void', points = 0, scored_at = ? WHERE match_id = ? AND cycle = ? AND innings = ? AND status = 'pending'")
        .run(new Date().toISOString(), state.id, state.cycle, innings);
    }
  }

  /**
   * Generate, persist and fan out one ball. Sequence allocation, the ball row,
   * the match state and prediction scoring commit in one transaction, and the
   * broadcast happens only after commit — so a client that receives seq N can
   * always fetch it (and everything before it) from the replay endpoint.
   */
  function generateBall(matchId = 'demo', customOutcome = null) {
    let ball;
    let state;
    let summary = null;
    let completedOver = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      state = loadState(matchId);
      if (!state) throw new Error(`unknown match ${matchId}`);
      if (state.status === 'innings_break') startSecondInnings(state);
      if (state.status === 'complete') state = startNewCycle(state);
      const outcome = customOutcome ? normalizeCustomOutcome(customOutcome) : randomOutcome();
      const applied = applyBall(state, outcome);
      completedOver = applied.completedOver;
      summary = applied.summary;
      const seq = state.lastSeq + 1;
      state.lastSeq = seq;
      const { completedOver: _co, summary: _summary, ...ballFields } = applied;
      ball = {
        seq,
        matchId,
        cycle: state.cycle,
        ...ballFields,
        timestamp: new Date().toISOString(),
      };
      ball.commentary = fallbackCommentary(ball);
      ball.commentarySource = llmConfig() ? 'grounded-pending-llm' : 'grounded';
      db.prepare(`
        INSERT INTO balls (match_id, seq, cycle, innings, over_number, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(matchId, seq, state.cycle, ball.innings, ball.over, JSON.stringify(ball), ball.timestamp);
      scoreCompletedOver(state, completedOver);
      if (applied.inningsEnded) {
        // Overs that will now never happen cannot be scored.
        if (ball.innings === 1) voidPendingPredictions(state, 1);
        else voidPendingPredictions(state, null);
      }
      saveState(state);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* no transaction active */ }
      throw err;
    }

    const match = publicMatch(state);
    broadcast({ ...ball, type: 'ball', seq: ball.seq, matchId, ball, match });
    if (summary) {
      broadcast({ type: 'innings_summary', matchId, seq: ball.seq, summary, match });
    }
    if (completedOver) {
      broadcast({
        type: 'leaderboard', matchId, cycle: state.cycle,
        leaderboard: getLeaderboard(matchId, state.cycle),
      });
    }
    queueCommentaryEnhancement(ball);
    return ball;
  }

  /* ---------- HTTP layer ---------- */

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });
  app.use(express.json({ limit: '32kb' }));

  function publicUser(user) {
    return { id: user.id, email: user.email, name: user.name, role: user.role };
  }

  function authenticate(req) {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return null;
    const payload = verifyToken(token, jwtSecret);
    if (!payload) return null;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
    return user || null;
  }

  function requireAuth(req, res, next) {
    const user = authenticate(req);
    if (!user) return res.status(401).json({ error: 'authentication required' });
    req.user = user;
    return next();
  }

  function requireAdmin(req, res, next) {
    const user = authenticate(req);
    if (!user) return res.status(401).json({ error: 'authentication required' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'admin role required' });
    req.user = user;
    return next();
  }

  function rateLimited(map, key, limit, windowMs) {
    const now = Date.now();
    const hits = (map.get(key) || []).filter((t) => now - t < windowMs);
    if (hits.length >= limit) {
      map.set(key, hits);
      return Math.ceil((windowMs - (now - hits[0])) / 1000);
    }
    hits.push(now);
    map.set(key, hits);
    return 0;
  }

  function requireMatch(req, res, next) {
    const state = loadState(req.params.id);
    if (!state) return res.status(404).json({ error: 'match not found' });
    req.matchState = state;
    return next();
  }

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  app.post('/api/auth/signup', (req, res) => {
    const email = cleanText(req.body?.email, 254).toLowerCase();
    const name = cleanText(req.body?.name, 60);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!isEmail(email)) return res.status(400).json({ error: 'a valid email is required' });
    if (!name) return res.status(400).json({ error: 'name is required' });
    if (password.length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });
    const retryAfter = rateLimited(authRate, `signup:${req.ip}`, 20, 10 * 60 * 1000);
    if (retryAfter) return res.status(429).json({ error: 'too many attempts, try again later' });
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) return res.status(409).json({ error: 'an account with this email already exists' });
    // Role is always 'fan' on signup — a client-supplied role is ignored.
    const user = {
      id: crypto.randomUUID(), email, name, role: 'fan',
    };
    db.prepare('INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(user.id, email, name, hashPassword(password), 'fan', new Date().toISOString());
    return res.status(201).json({ token: signToken(user, jwtSecret), user });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = cleanText(req.body?.email, 254).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!isEmail(email) || !password) return res.status(400).json({ error: 'email and password are required' });
    const retryAfter = rateLimited(authRate, `login:${req.ip}:${email}`, 20, 10 * 60 * 1000);
    if (retryAfter) return res.status(429).json({ error: 'too many attempts, try again later' });
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'invalid email or password' });
    }
    const safe = publicUser(user);
    return res.json({ token: signToken(safe, jwtSecret), user: safe });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

  app.get('/api/matches', (req, res) => {
    const rows = db.prepare('SELECT state_json FROM matches ORDER BY id ASC').all();
    const matches = rows.map((r) => publicMatch(JSON.parse(r.state_json)));
    res.json({ matches });
  });

  app.get('/api/matches/:id', requireMatch, (req, res) => {
    res.json({
      match: publicMatch(req.matchState),
      recentBalls: getRecentBalls(req.params.id, 30),
      leaderboard: getLeaderboard(req.params.id, req.matchState.cycle),
    });
  });

  app.get('/api/matches/:id/balls', requireMatch, (req, res) => {
    const since = Number.parseInt(req.query.since ?? '0', 10);
    if (Number.isNaN(since) || since < 0) return res.status(400).json({ error: 'since must be a non-negative integer' });
    const limitParam = req.query.limit ? Number.parseInt(req.query.limit, 10) : null;
    const limit = limitParam && limitParam > 0 ? Math.min(limitParam, 10000) : null;
    const balls = getBalls(req.params.id, since, limit);
    return res.json({ matchId: req.params.id, balls, lastSeq: req.matchState.lastSeq });
  });

  app.post('/api/matches/:id/predictions', requireAuth, requireMatch, (req, res) => {
    const state = req.matchState;
    const innings = Number(req.body?.innings);
    const over = Number(req.body?.over);
    const bucket = normalizeBucket(req.body?.bucket);
    if (!Number.isInteger(innings) || innings < 1 || innings > 2) {
      return res.status(400).json({ error: 'innings must be 1 or 2' });
    }
    if (!Number.isInteger(over) || over < 1 || over > MAX_OVERS) {
      return res.status(400).json({ error: `over must be an integer between 1 and ${MAX_OVERS} (1-indexed)` });
    }
    if (!bucket) return res.status(400).json({ error: "bucket must be one of '0-5', '6-10', '11+'" });
    if (state.status === 'complete') {
      return res.status(409).json({ error: 'match is complete; predictions reopen with the next match' });
    }
    if (innings < state.innings || (innings === state.innings && state.status === 'innings_break')) {
      return res.status(409).json({ error: 'predictions for that innings are locked' });
    }
    if (innings === state.innings) {
      const completedOvers = Math.floor(state.legalBalls / 6);
      const earliestOpenOver = state.overStarted ? completedOvers + 2 : completedOvers + 1;
      if (over < earliestOpenOver) {
        return res.status(409).json({ error: `over ${over} has already started or finished; predictions are locked` });
      }
    }
    const prediction = {
      id: crypto.randomUUID(),
      matchId: req.params.id,
      cycle: state.cycle,
      userId: req.user.id,
      innings,
      over,
      bucket,
      points: null,
      actualRuns: null,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    try {
      db.prepare(`
        INSERT INTO predictions (id, match_id, cycle, user_id, innings, over_number, bucket, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(prediction.id, prediction.matchId, prediction.cycle, prediction.userId,
        innings, over, bucket, prediction.createdAt);
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'you already have a prediction for that over' });
      }
      throw err;
    }
    return res.status(201).json({ ...prediction, prediction });
  });

  app.get('/api/matches/:id/predictions', requireAuth, requireMatch, (req, res) => {
    const rows = db.prepare(`
      SELECT id, match_id AS matchId, cycle, user_id AS userId, innings, over_number AS over,
        bucket, points, actual_runs AS actualRuns, status, created_at AS createdAt
      FROM predictions WHERE match_id = ? AND cycle = ? AND user_id = ?
      ORDER BY innings ASC, over_number ASC
    `).all(req.params.id, req.matchState.cycle, req.user.id);
    res.json({ predictions: rows });
  });

  app.get('/api/matches/:id/leaderboard', requireMatch, (req, res) => {
    res.json({
      matchId: req.params.id,
      cycle: req.matchState.cycle,
      leaderboard: getLeaderboard(req.params.id, req.matchState.cycle),
    });
  });

  function requireChatMatch(req, res, next) {
    if (/^espn-\d+$/.test(req.params.id)) { req.matchState = { cycle: 1 }; return next(); }
    return requireMatch(req, res, next);
  }

  app.get('/api/live-matches', async (req, res) => {
    try {
      const data = await liveMatches.getMatches();
      return res.json({ matches: data.matches, fetchedAt: new Date(data.fetchedAt).toISOString(), source: data.source, stale: Boolean(data.stale) });
    } catch {
      return res.status(502).json({ error: 'live match feed unavailable right now' });
    }
  });

  app.get('/api/live-matches/:id', async (req, res) => {
    try {
      const { matches } = await liveMatches.getMatches();
      const match = matches.find((m) => m.id === req.params.id);
      if (!match) return res.status(404).json({ error: 'match not found in live feed' });
      return res.json({ match });
    } catch {
      return res.status(502).json({ error: 'live match feed unavailable right now' });
    }
  });

  app.post('/api/live-matches/:id/ask', async (req, res) => {
    const question = cleanText(req.body?.question, 500);
    if (!question) return res.status(400).json({ error: 'question is required' });
    const user = authenticate(req);
    const retryAfter = rateLimited(askRate, user ? user.id : req.ip, 30, 60 * 1000);
    if (retryAfter) return res.status(429).json({ error: 'too many questions, try again shortly' });
    try {
      const { matches } = await liveMatches.getMatches();
      const match = matches.find((m) => m.id === req.params.id);
      if (!match) return res.status(404).json({ error: 'match not found in live feed' });
      return res.json({ answer: askLiveMatch(question, match) });
    } catch {
      return res.status(502).json({ error: 'live match feed unavailable right now' });
    }
  });

  app.get('/api/live-matches/:id/scorecard', async (req, res) => {
    try {
      const { matches } = await liveMatches.getMatches();
      const match = matches.find((m) => m.id === req.params.id);
      if (!match) return res.status(404).json({ error: 'match not found in live feed' });
      return res.json({ scorecard: await liveMatches.getScorecard(match) });
    } catch {
      return res.status(502).json({ error: 'scorecard unavailable right now' });
    }
  });

  app.post('/api/live-matches/:id/predictions', requireAuth, async (req, res) => {
    const teamName = cleanText(req.body?.team, 80);
    if (!teamName) return res.status(400).json({ error: 'team is required' });
    try {
      const { matches } = await liveMatches.getMatches();
      const match = matches.find((m) => m.id === req.params.id);
      if (!match) return res.status(404).json({ error: 'match not found in live feed' });
      if (match.state === 'completed') return res.status(409).json({ error: 'match already completed; predictions are locked' });
      const team = match.teams.find((x) => x.name === teamName);
      if (!team) return res.status(400).json({ error: 'team is not playing this match' });
      const existing = db.prepare('SELECT * FROM live_predictions WHERE match_id = ? AND user_id = ?')
        .get(match.id, req.user.id);
      if (existing) {
        db.prepare('UPDATE live_predictions SET team_name = ?, created_at = ? WHERE id = ?')
          .run(team.name, new Date().toISOString(), existing.id);
      } else {
        db.prepare(`INSERT INTO live_predictions (id, match_id, user_id, user_name, team_name, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(crypto.randomUUID(), match.id, req.user.id, req.user.name, team.name, new Date().toISOString());
      }
      return res.status(existing ? 200 : 201).json({ prediction: { matchId: match.id, team: team.name, status: 'pending' } });
    } catch {
      return res.status(502).json({ error: 'live match feed unavailable right now' });
    }
  });

  app.get('/api/live-matches/:id/predictions', async (req, res) => {
    try {
      const { matches } = await liveMatches.getMatches();
      const match = matches.find((m) => m.id === req.params.id);
      if (!match) return res.status(404).json({ error: 'match not found in live feed' });
      const winner = match.teams.find((x) => x.winner)?.name || null;
      const rows = db.prepare('SELECT * FROM live_predictions WHERE match_id = ? ORDER BY created_at')
        .all(match.id);
      const predictions = rows.map((r) => ({
        userName: r.user_name, team: r.team_name,
        status: match.state === 'completed' ? 'scored' : 'pending',
        points: match.state === 'completed' ? (winner && r.team_name === winner ? 10 : 0) : null,
      }));
      const user = authenticate(req);
      const mine = user ? predictions.find((x, i) => rows[i].user_id === user.id) || null : null;
      return res.json({ matchId: match.id, state: match.state, winner, predictions, mine });
    } catch {
      return res.status(502).json({ error: 'live match feed unavailable right now' });
    }
  });

  app.get('/api/matches/:id/chat', requireChatMatch, (req, res) => {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit ?? '50', 10) || 50, 1), 200);
    res.json({ matchId: req.params.id, messages: getRecentChat(req.params.id, limit) });
  });

  app.post('/api/matches/:id/chat', requireAuth, requireChatMatch, async (req, res) => {
    const text = cleanText(req.body?.text, 500);
    if (!text) return res.status(400).json({ error: 'text is required' });
    const retryAfter = rateLimited(chatRate, `${req.user.id}:${req.params.id}`, 5, 10 * 1000);
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'rate limit exceeded: 5 messages per 10 seconds', retryAfter });
    }
    const moderation = await moderateChat(text);
    if (moderation.blocked) {
      return res.status(422).json({ error: 'message blocked by moderation', reason: moderation.reason });
    }
    const message = {
      id: crypto.randomUUID(),
      matchId: req.params.id,
      cycle: req.matchState.cycle,
      userId: req.user.id,
      userName: req.user.name,
      text,
      createdAt: new Date().toISOString(),
    };
    db.prepare(`
      INSERT INTO chat_messages (id, match_id, cycle, user_id, user_name, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(message.id, message.matchId, message.cycle, message.userId, message.userName, text, message.createdAt);
    broadcast({ type: 'chat', matchId: req.params.id, message });
    return res.status(201).json({ ...message, message });
  });

  app.post('/api/matches/:id/ask', requireMatch, async (req, res) => {
    const question = cleanText(req.body?.question, 500);
    if (!question) return res.status(400).json({ error: 'question is required' });
    const user = authenticate(req);
    const retryAfter = rateLimited(askRate, user ? user.id : req.ip, 30, 60 * 1000);
    if (retryAfter) return res.status(429).json({ error: 'too many questions, try again shortly' });
    const state = req.matchState;
    const balls = getCycleBalls(req.params.id, state.cycle);
    const leaderboard = getLeaderboard(req.params.id, state.cycle);
    const answer = await askMatch(question, state, balls, leaderboard);
    return res.json({ answer });
  });

  app.post('/api/matches/:id/simulate', requireAdmin, requireMatch, (req, res) => {
    const action = req.body?.action;
    try {
      if (action === 'pause' || action === 'resume') {
        const state = req.matchState;
        state.paused = action === 'pause';
        saveState(state);
        broadcast({ ...snapshotEvent(req.params.id), type: 'snapshot' });
        return res.json({ ok: true, paused: state.paused, match: publicMatch(state) });
      }
      if (action === 'reset') {
        const state = req.matchState;
        voidPendingPredictions(state, null);
        const fresh = startNewCycle(state);
        saveState(fresh);
        broadcast(snapshotEvent(req.params.id));
        return res.json({ ok: true, match: publicMatch(fresh) });
      }
      const count = Math.min(Math.max(Number(req.body?.balls) || 1, 1), 240);
      const custom = req.body?.ball || null;
      const balls = [];
      for (let i = 0; i < count; i += 1) balls.push(generateBall(req.params.id, custom));
      const state = stateCache.get(req.params.id);
      return res.json({ ok: true, ball: balls[balls.length - 1], balls, match: publicMatch(state) });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

  app.use(express.static(PUBLIC_DIR, {
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));
  app.get('*', (req, res) => {
    if (req.accepts('html')) return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    return res.status(404).json({ error: 'not found' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON body' });
    console.error(err);
    return res.status(500).json({ error: 'internal server error' });
  });

  /* ---------- lifecycle ---------- */

  ensureAdmin();
  const demoState = ensureDemoMatch();
  const seedInitialBall = options.seedInitialBall ?? simulatorEnabled;
  if (seedInitialBall && demoState.lastSeq === 0) {
    try { generateBall('demo'); } catch (err) { console.error('[simulator] seed ball failed', err); }
  }

  function startSimulator() {
    if (!simulatorEnabled || simulatorTimer || !(ballIntervalMs > 0)) return;
    simulatorTimer = setInterval(() => {
      try {
        const state = stateCache.get('demo') || loadState('demo');
        if (state && !state.paused) generateBall('demo');
      } catch (err) {
        console.error('[simulator]', err.message);
      }
    }, ballIntervalMs);
    simulatorTimer.unref?.();
  }

  return {
    app,
    server,
    db,
    generateBall,
    clients,
    async listen(port = Number(process.env.PORT || 3000)) {
      await initRedis();
      startSimulator();
      return new Promise((resolve) => {
        server.listen(port, () => resolve(server.address().port));
      });
    },
    async close() {
      if (simulatorTimer) clearInterval(simulatorTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const client of clients) {
        try { client.ws.terminate(); } catch { /* already closed */ }
      }
      clients.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      try { await redisSubscriber?.quit(); } catch { /* ignore */ }
      try { await redisPublisher?.quit(); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
    },
  };
}
