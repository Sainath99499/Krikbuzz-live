# Krikbuzz Live 🏏

A live cricket match centre showing **real currently-live matches** (via
ESPN's public scorepanel API, polled and cached server-side for ~45s):
Matches list with filters/search/favourites, full live **Scorecard**,
generated **Commentary**, winner **Predict**ions with poll bars, moderated
**Fan chat**, and grounded **Ask the match** — plus an interactive win
predictor, score-change flash and auto-refresh countdown. See
[ARCHITECTURE.md](ARCHITECTURE.md) for the diagram, data model and trade-offs.

**Live:** https://krikbuzz-live-qxhm.onrender.com (works signed-out; sign up
in the UI to predict/chat. Render free sleeps after ~15 idle minutes — first
load may take ~1 minute to wake.)

> Note: the original assignment brief mandated an always-live simulated demo
> match. That engine (sequenced balls, store-then-broadcast, reconnect replay,
> predictions, AI commentary) is still in the codebase and covered by tests,
> but the product UI now shows real matches only and the simulator is disabled
> in production (`SIMULATOR_ENABLED=false` in `render.yaml`). Set it to `true`
> to bring the demo match centre back.

## Quick start

```bash
npm install
npm start          # http://localhost:3000
npm test           # 21 contract + unit tests
```

Requires Node 24 (uses the built-in `node:sqlite`, so there is no native
build step and no database server to install).

Demo admin (seeded on first boot, override in production):

```
email:    admin@krikbuzz.live
password: Admin@123
```

Fans sign up in the UI. Signup always creates a `fan`; only the seeded admin
(or `ADMIN_EMAIL`) has the `admin` role, enforced on the server.

## What's inside

| Requirement | How it's done |
|---|---|
| **M1 Auth & roles** | scrypt-hashed passwords, HS256 JWT bearer tokens, roles checked server-side on every protected route. A client-supplied `role` at signup is ignored. |
| **M2 Live feed** | Every delivery is stored with a per-match monotonic `seq`. Wides/no-balls add runs but never advance legal balls, so overs and run rate are correct to the ball. |
| **M3 Realtime** | WebSocket hub fans each ball out to every client of the match (one serialised payload, slow consumers dropped with a reconnect hint). Reconnect with `?since=<lastSeq>` replays every missed ball in order before live balls. Verified with a 50-client < 1s fan-out test. |
| **M4 Predictions** | Predict the runs bucket (`0-5`, `6-10`, `11+`) for an upcoming over. Locked the moment the over starts (including a wide first ball), one per fan per over (DB unique constraint), scored when the over ends: **10** exact, **3** adjacent. Live leaderboard over WebSocket. |
| **M5 Fan chat** | Realtime per-match chat, 5 messages / 10s rate limit (HTTP 429), moderation blocks abuse with HTTP 422 before anything is stored or broadcast. |
| **M6 AI** | One commentary line per ball, generated from the ball data only, never blocking the feed. "Ask the match" answers from stored data and refuses what the data can't support. Optional LLM (Groq/OpenRouter/Gemini) may only *rephrase* grounded facts — output with any new number/name is rejected. |
| **M7 Product quality** | Mobile-first responsive UI, loading skeleton, empty/error/offline states, keyboard focus, ARIA live score, labelled controls, tab interface. |
| **G1 Redis scale-out** | Set `REDIS_URL` and ball/chat/leaderboard events are published to Redis pub/sub; sibling instances fan them out to their local sockets. |
| **G2 Innings summary** | At each innings break: 3 highlights (top scorer, best bowler, biggest over/boundaries), stored, broadcast, and answerable via Ask. |
| **Bonus** | PWA (installable, offline scorecard via service worker + cached snapshot), wicket notifications, voice "Ask the match" (speech recognition + spoken answer where supported). |

## Architecture

```
                 ┌──────────────────────────── one Node process ───────────────────────────┐
 Browser (PWA)   │  Express API ── auth · matches · predictions · chat · ask · simulate      │
  ├─ HTTP ──────▶│       │                                                                   │
  └─ WS /ws ────▶│  WS hub ── per-match client sets, replay queue, heartbeat, backpressure  │
                 │       ▲                                                                   │
                 │  Simulator (2.5s) ──▶ match engine ──▶ SQLite (WAL)                      │
                 │                            │            users · balls · predictions · chat │
                 │                            └─▶ commentary (grounded, async LLM rewrite)   │
                 └───────────────────────────────────────────────────────────────────────────┘
 Optional: REDIS_URL ──▶ pub/sub fan-out to sibling instances (run the simulator on one leader)
 Optional: GROQ_API_KEY / OPENROUTER_API_KEY / GEMINI_API_KEY ──▶ LLM rephrasing + moderation second opinion
```

Key design decisions:

- **Store-then-broadcast.** Sequence allocation, the ball row, match state and
  prediction scoring commit in one SQLite transaction; the WebSocket broadcast
  happens after commit. A client that sees `seq N` can always fetch `N` (and
  everything before it) from `GET /api/matches/:id/balls?since=`.
- **Replay before live.** On reconnect, missed balls stream in seq order while
  live events queue per-client; the queue flushes after the snapshot,
  deduplicated by seq. Ordering is never violated.
- **One legal-ball accountant.** All scoreboard maths lives in
  `src/matchEngine.js`; extras, strike rotation, bowler limits (4 overs),
  innings/match transitions and summaries are pure state transitions, unit-tested.
- **AI cannot invent.** Commentary and answers are computed deterministically
  from stored data first. An LLM, when configured, only rephrases; a validator
  rejects any rewrite containing a number (or, for Ask, a name) that wasn't in
  the grounded text. Commentary enhancement runs in a bounded async queue off
  the live path — the ball is broadcast immediately with the grounded line.

## API contract

Base URL is your deployment origin. Auth is `Authorization: Bearer <token>`.
Overs are **1-indexed** everywhere (`over: 1` is the first over); each match
payload includes `nextPrediction: {innings, over}` — the next over fans can predict.

| Endpoint | Auth | Description |
|---|---|---|
| `GET /api/health` | – | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email,password,name}` | – | `201 {token, user}`; role is always `fan` |
| `POST /api/auth/login` `{email,password}` | – | `{token, user}` |
| `GET /api/live-matches` | – | `{matches: [...]}` real live/upcoming/completed matches (ESPN, cached) |
| `GET /api/live-matches/:id/scorecard` | – | full batting/bowling scorecard, extras, fall of wickets |
| `POST /api/live-matches/:id/predictions` `{team}` | fan | pick the winner (10 pts); changeable until completion |
| `GET /api/live-matches/:id/predictions` | – | picks, poll counts and your pick |
| `POST /api/live-matches/:id/ask` `{question}` | – | `{answer}` grounded in live score data, or a refusal |
| `GET /api/matches` | – | `{matches: [...]}` demo match scoreboard state |
| `GET /api/matches/:id` | – | `{match, recentBalls, leaderboard}` |
| `GET /api/matches/:id/balls?since=<seq>` | – | `{balls: [...]}` — every ball after `seq`, in order |
| `POST /api/matches/:id/predictions` `{innings, over, bucket}` | fan | `201`; `409` if locked or duplicate; bucket ∈ `0-5`, `6-10`, `11+` |
| `GET /api/matches/:id/predictions` | fan | your predictions for the current match |
| `GET /api/matches/:id/leaderboard` | – | `{leaderboard: [{rank, name, points, correct, predictions, ...}]}` |
| `POST /api/matches/:id/chat` `{text}` | fan | `201`; `422` moderated; `429` over 5 msgs/10s |
| `GET /api/matches/:id/chat?limit=50` | – | recent chat history |
| `POST /api/matches/:id/ask` `{question}` | – | `{answer}` grounded in stored data, or a refusal |
| `POST /api/matches/:id/simulate` | **admin** | `{}` one ball · `{balls:n}` · `{ball:{runs:4}}` deterministic ball (`{wicket:true}`, `{extraType:"wide"}`) · `{action:"pause"\|"resume"\|"reset"}` |

### WebSocket

```
ws://<host>/ws?matchId=demo            → snapshot, then live events
ws://<host>/ws?matchId=demo&since=123  → balls 124… in order, snapshot, then live
```

Message types: `ball` (`{type:"ball", seq, ball, match}`), `snapshot`
(scoreboard + recent balls/chat + leaderboard), `chat`, `commentary`
(LLM-refined line for an earlier `seq`), `leaderboard`, `innings_summary`.
Clients are read-only on the socket; chat and predictions go through HTTP so
auth, rate limits and moderation are enforced in exactly one place.

## Configuration

Copy `.env.example`. Everything is optional for a local demo.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP + WS port |
| `DATABASE_PATH` | `./data/krikbuzz.sqlite` | SQLite file (put on a persistent disk in production) |
| `JWT_SECRET` | dev secret | **Set this in production** |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | demo admin | Seeded admin account |
| `BALL_INTERVAL_MS` | `2500` | Simulator pace (must stay ≤ 3000 for the contract) |
| `SIMULATOR_ENABLED` | `true` | Set `false` on non-leader instances when scaling out |
| `REDIS_URL` | – | Enables Redis pub/sub fan-out across instances |
| `GROQ_API_KEY` / `OPENROUTER_API_KEY` / `GEMINI_API_KEY` / `LLM_API_KEY` (+`LLM_BASE_URL`, `LLM_MODEL`) | – | Optional LLM rephrasing of commentary/answers |
| `LLM_MODERATION` | `false` | `true` = LLM second opinion on chat, on top of the local classifier |

Without an LLM key the app is fully functional: commentary and answers come
from the grounded generator, and chat moderation uses the local classifier
(profanity, slurs incl. common Hindi abuse, threats, targeted harassment,
leet-speak normalised). With a key, the model improves phrasing and can
moderate — but the grounding validator still has the final say.

## Deploy

Any host that runs a long-lived Node process with WebSockets works
(Render, Railway, Fly.io, a VPS). Serverless-only platforms won't, because of
the simulator and socket hub.

```bash
# Docker
docker build -t krikbuzz-live .
docker run -p 3000:3000 -e JWT_SECRET=change-me -e ADMIN_PASSWORD=change-me \
  -v krikbuzz-data:/app/data krikbuzz-live
```

`render.yaml` is included for a one-click Render deploy (set a persistent disk
for `/app/data` if you want history to survive restarts; the demo re-seeds
cleanly without one). Note that free tiers that sleep when idle will pause the
simulator until the next request wakes them — use an always-on instance for
the evaluated live link. For two instances: give both the same `REDIS_URL` and
a shared `DATABASE_PATH` volume (or move to Postgres), run the simulator on
one (`SIMULATOR_ENABLED=false` on the other), and put them behind a load
balancer with WebSocket support.

## Tests

```bash
npm test
```

21 tests: the full HTTP/WS contract (auth, roles, locking, scoring, replay
ordering, **50-client fan-out < 1s**, chat moderation + rate limit, grounded
Ask + refusal, innings summaries, demo looping with continuing seq) plus unit
tests for buckets/scoring, legal-ball accounting, extras, wickets, moderation
and commentary grounding. Tests run against an in-memory DB with the simulator
driven manually via the admin endpoint, so they're deterministic.

## Walkthrough notes

**How does a reconnecting fan get missed balls?**
The client persists its last `seq`. On reconnect it opens
`/ws?matchId=demo&since=<lastSeq>`; the server queries stored balls with
`seq > since`, streams them in order (chunked so a long absence doesn't block
the event loop), queues any live balls that arrive meanwhile, then sends a
snapshot and flushes the queue deduplicated by seq. The UI shows a
"Caught up — replayed N missed balls" toast. The same replay is available over
HTTP at `/balls?since=`.

**How do you stop the AI inventing stats?**
The model never sees a blank page. Facts are computed from the database first
(top scorer, score, boundaries…), and the deterministic answer/commentary is
already correct before any LLM is involved. If an LLM is configured it may
only rephrase that text, and a validator extracts every number (and, for Ask,
every capitalised name) from its output and rejects the rewrite if anything
wasn't in the grounded source. Unanswerable questions ("will it rain?",
"who will win?") get an explicit refusal plus whatever the data *can* say.

**What breaks first at 100,000 fans?**
Not the ball feed — one small JSON payload every 2.5s is trivial to fan out;
the cost is 100k idle sockets (file descriptors, memory per connection,
heartbeat traffic) and chat write volume. The path: (1) multiple hub
instances behind a load balancer with Redis pub/sub (already wired via
`REDIS_URL`), simulator on a single leader; (2) move SQLite → Postgres (the
schema and queries are portable; balls are append-only and predictions/chat
are indexed by match), which also makes multi-writer admin actions safe;
(3) shard chat fan-out / sample presence, and put the static PWA on a CDN;
(4) rate-limit and moderate chat at the edge. The sequenced-ball + replay
design means clients can always resync from any instance, which is what makes
horizontal scaling safe here.

## Project structure

```
src/
  server.js       entry point
  app.js          Express API, WS hub, simulator loop, Redis fan-out
  matchEngine.js  pure cricket state machine (legal balls, overs, summaries)
  ai.js           grounded commentary / Ask / moderation (+ optional LLM)
  db.js           SQLite schema (users, matches, balls, predictions, chat)
  util.js         JWT, scrypt passwords, buckets & scoring
public/           mobile-first PWA (vanilla JS, no build step)
test/             contract + unit tests (node:test)
```
