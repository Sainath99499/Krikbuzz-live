# Krikbuzz Live — Architecture

## What it is

A live cricket match centre. The deployed product shows **real
currently-live matches** from ESPN's public scorepanel/summary APIs, with a
full live scorecard, generated commentary, winner predictions, moderated fan
chat and grounded "Ask the match" per match. The codebase also contains the
assignment brief's always-live simulated demo match (sequenced ball feed,
WebSocket fan-out with reconnect replay, per-over predictions, AI
commentary); it is disabled in production (`SIMULATOR_ENABLED=false`) and
covered by the contract tests.

## Diagram

```mermaid
flowchart LR
  Browser["Browser PWA<br/>Matches · Scorecard · Commentary<br/>Predict · Chat · Ask"]
  subgraph Node["One Node 24 process (Render)"]
    API["Express API<br/>auth · live-matches · scorecard<br/>predictions · chat · ask"]
    Cache["ESPN cache<br/>scorepanel + per-match summary<br/>~45s TTL, stale-on-error"]
    Hub["WebSocket hub<br/>per-match rooms, replay queue<br/>(demo match)"]
    Engine["Match engine + simulator<br/>(demo, off in production)"]
    AI["Grounded AI<br/>commentary · Ask · moderation<br/>optional LLM rephrase + validator"]
    DB[("SQLite WAL<br/>users · balls · predictions<br/>live_predictions · chat")]
  end
  ESPN["ESPN public APIs<br/>scorepanel · match summary"]
  Redis["Redis pub/sub (optional)<br/>multi-instance fan-out"]
  LLM["Groq / OpenRouter / Gemini<br/>(optional)"]

  Browser -->|HTTPS| API
  Browser -->|WSS /ws| Hub
  API --> Cache --> ESPN
  API --> DB
  API --> AI
  Engine --> DB
  Engine --> Hub
  Hub -.-> Redis
  AI -.-> LLM
```

## Data model

| Table | Purpose | Key constraints |
|---|---|---|
| `users` | Fans and the seeded admin | Unique email; scrypt password hash; role `fan`/`admin` checked server-side |
| `matches` | Demo match state snapshot (JSON) | One row per match id |
| `balls` | Every demo delivery, sequenced | PK `(match_id, seq)`; seq is monotonic per match |
| `predictions` | Demo per-over bucket predictions | Unique `(match, cycle, user, innings, over)` — one per fan per over |
| `live_predictions` | Real-match winner picks | Unique `(match_id, user_id)`; changeable until the match completes |
| `chat_messages` | Per-match fan chat (demo and real) | Indexed by `(match_id, created_at)`; moderation runs before insert |

Real-match scores and scorecards are **not** stored: they are fetched from
ESPN, normalised (`src/liveMatches.js`), cached in memory for ~45 seconds and
served stale if ESPN fails. Only user-generated data (accounts, picks, chat)
is persisted.

## Key decisions and trade-offs

- **Real matches over the demo in production.** The brief mandated an
  always-live simulated demo so evaluation works at any hour. The product
  decision was to show real matches instead; the demo engine stays in the
  codebase behind one env var (`SIMULATOR_ENABLED`) as a safety net, and its
  contract is still test-covered. Trade-off: real free feeds update roughly
  every minute and have no ball-by-ball text, so commentary is generated from
  scorecard state and predictions are match-winner picks rather than per-over.
- **Store-then-broadcast (demo feed).** Sequence allocation, the ball row,
  match state and prediction scoring commit in one SQLite transaction; the
  WebSocket broadcast happens after commit, so any ball a client sees can be
  re-fetched by `seq`.
- **Replay before live.** A reconnecting client sends `since=<lastSeq>`;
  missed balls stream in order while live events queue per client, then flush
  deduplicated by `seq`. Ordering is never violated.
- **AI cannot invent.** Commentary and Ask answers are computed
  deterministically from stored/live data first. An optional LLM may only
  rephrase; a validator rejects output containing numbers (or, for Ask,
  names) absent from the grounded text. Unanswerable questions get an explicit
  refusal. Commentary generation never blocks the feed.
- **Writes over HTTP, reads over WebSocket.** Chat and predictions go through
  REST so auth, rate limits (chat 5/10s → 429) and moderation (422) are
  enforced in exactly one place; sockets are read-only apart from ping.
- **SQLite, deliberately.** Built into Node 24 (`node:sqlite`), zero native
  build, WAL mode, parameterised SQL that maps 1:1 to Postgres. The limit is
  a single writer — see scaling.
- **Network-first service worker.** The PWA shell loads fresh on every deploy
  and falls back to cache offline; a cache-first shell previously hid new
  versions from returning users.

## Scaling: what breaks first at 100,000 fans

1. **WebSocket connections and chat fan-out** on one process (memory, file
   descriptors, serialisation). Fix already wired: `REDIS_URL` pub/sub so
   sibling instances fan out to their local sockets; run the simulator on one
   leader (`SIMULATOR_ENABLED=false` elsewhere).
2. **SQLite write contention** (chat, predictions). Move to Postgres; the SQL
   is portable and the schema above carries over unchanged.
3. **Upstream ESPN polling** does not scale with users — it is already
   server-side cached and shared by all visitors, so it stays ~1 call/45s
   regardless of fan count.

## Security notes

- Passwords: scrypt with per-user salt. Auth: HS256 JWT bearer tokens;
  signup always creates `fan` (client-supplied role ignored); admin routes
  check role server-side.
- No secrets in the repo: production `JWT_SECRET`/`ADMIN_PASSWORD` are
  generated by Render and live only in its env vars; `.env.example` documents
  names, not values.
- Chat is moderated before storage/broadcast and rate-limited per user.
