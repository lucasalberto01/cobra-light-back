import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const DB_PATH = process.env.DATABASE_PATH
  ? path.resolve(process.cwd(), process.env.DATABASE_PATH)
  : path.join(DATA_DIR, 'cobra-light.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 8000;
`);

const SCHEMA_VERSION = 2;

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collected_at TEXT NOT NULL,
      source_updated_at TEXT,
      state_updated_at TEXT,
      municipalities_updated_at TEXT,
      neighborhoods_updated_at TEXT,
      customers_affected INTEGER NOT NULL,
      customers_total INTEGER NOT NULL,
      pct_with_power REAL NOT NULL,
      occurrences_count INTEGER NOT NULL,
      teams_count INTEGER NOT NULL,
      chi REAL NOT NULL,
      duration_hours REAL NOT NULL,
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_collected ON snapshots(collected_at);

    CREATE TABLE IF NOT EXISTS municipalities (
      snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
      municipality_key TEXT NOT NULL,
      municipality TEXT NOT NULL,
      occurrences INTEGER NOT NULL,
      affected INTEGER NOT NULL,
      clients INTEGER NOT NULL,
      pct_with_power REAL NOT NULL,
      chi REAL NOT NULL,
      duration_hours REAL NOT NULL,
      teams INTEGER NOT NULL,
      status TEXT NOT NULL,
      source_updated_at TEXT,
      PRIMARY KEY (snapshot_id, municipality_key)
    );

    CREATE TABLE IF NOT EXISTS neighborhoods (
      snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
      region_key TEXT NOT NULL,
      geo_key TEXT,
      municipality_key TEXT NOT NULL,
      municipality TEXT NOT NULL,
      neighborhood TEXT NOT NULL,
      occurrences INTEGER NOT NULL,
      affected INTEGER NOT NULL,
      clients INTEGER NOT NULL,
      pct_impacted REAL NOT NULL,
      pct_with_power REAL NOT NULL,
      chi REAL NOT NULL,
      duration_hours REAL NOT NULL,
      teams INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      source_updated_at TEXT,
      matched INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (snapshot_id, region_key)
    );
    CREATE INDEX IF NOT EXISTS idx_neighborhoods_geo ON neighborhoods(snapshot_id, geo_key);

    CREATE TABLE IF NOT EXISTS occurrences (
      snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
      number TEXT NOT NULL,
      municipality_key TEXT NOT NULL,
      municipality TEXT NOT NULL,
      neighborhood_key TEXT NOT NULL,
      neighborhood TEXT NOT NULL,
      type TEXT NOT NULL,
      situation TEXT NOT NULL,
      affected INTEGER NOT NULL,
      reported_at TEXT,
      duration_hours REAL,
      chi REAL NOT NULL,
      teams_count INTEGER NOT NULL,
      teams_json TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, number)
    );
    CREATE INDEX IF NOT EXISTS idx_occurrences_affected ON occurrences(snapshot_id, affected DESC);
    CREATE INDEX IF NOT EXISTS idx_occurrences_mun ON occurrences(snapshot_id, municipality_key);
    CREATE INDEX IF NOT EXISTS idx_occurrences_region ON occurrences(snapshot_id, municipality_key, neighborhood_key);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      scope TEXT NOT NULL,
      entity_key TEXT,
      entity_name TEXT,
      occurrence_number TEXT,
      municipality TEXT,
      neighborhood TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      metric TEXT,
      previous_value REAL,
      current_value REAL,
      delta REAL,
      metadata TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_snapshot ON events(snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

    CREATE TABLE IF NOT EXISTS collection_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      snapshot_id INTEGER,
      error TEXT,
      trigger TEXT NOT NULL DEFAULT 'auto',
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_started ON collection_runs(started_at DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS geo_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Migrações incrementais para bancos criados em versões anteriores durante o desenvolvimento.
  const neighborhoodCols = (db.prepare('PRAGMA table_info(neighborhoods)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!neighborhoodCols.includes('teams')) {
    db.exec('ALTER TABLE neighborhoods ADD COLUMN teams INTEGER NOT NULL DEFAULT 0');
  }

  const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (current < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

migrate();

export function getSetting<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(key: string, value: unknown): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value));
}

export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export { fs };
