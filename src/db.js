import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Persistent storage: SQLite (built into Node >= 22.5, so no native build step).
 * WAL mode lets readers proceed while the simulator writes one ball at a time.
 * The schema is deliberately portable — every query is parameterised SQL that
 * maps 1:1 onto Postgres if you outgrow a single file (see README "Scaling").
 */
export function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS balls (
      match_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      cycle INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (match_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_balls_match_cycle ON balls(match_id, cycle, innings, over_number);

    CREATE TABLE IF NOT EXISTS predictions (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      cycle INTEGER NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      bucket TEXT NOT NULL,
      points INTEGER,
      actual_runs INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scored','void')),
      created_at TEXT NOT NULL,
      scored_at TEXT,
      UNIQUE (match_id, cycle, user_id, innings, over_number)
    );
    CREATE INDEX IF NOT EXISTS idx_predictions_match ON predictions(match_id, cycle, status);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      cycle INTEGER NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      user_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_match ON chat_messages(match_id, created_at);

    CREATE TABLE IF NOT EXISTS live_predictions (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      user_name TEXT NOT NULL,
      team_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (match_id, user_id)
    );
  `);
  return db;
}
