import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

/**
 * Camada de acesso ao banco com dois drivers:
 * - PostgreSQL quando DATABASE_URL está definido (produção no CobraPloy);
 * - SQLite (node:sqlite) como fallback local e nos testes.
 *
 * As consultas usam placeholders `?`; o driver PostgreSQL os converte para `$1..$n`.
 * Datas são armazenadas como texto ISO 8601 em ambos os bancos.
 */

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const DB_PATH = process.env.DATABASE_PATH
  ? path.resolve(process.cwd(), process.env.DATABASE_PATH)
  : path.join(DATA_DIR, 'cobra-light.db');

const DATABASE_URL = (process.env.DATABASE_URL ?? '').trim();
export const DB_MODE: 'postgres' | 'sqlite' = DATABASE_URL ? 'postgres' : 'sqlite';
export const PG_SCHEMA = (process.env.PG_SCHEMA ?? '').trim();
export const DB_LABEL = DB_MODE === 'postgres' ? 'PostgreSQL' : 'SQLite';

type Row = Record<string, any>;
export type DbParam = string | number | boolean | null | undefined | Date;

export interface DbExecutor {
  query<T = Row>(sql: string, params?: DbParam[]): Promise<T[]>;
  get<T = Row>(sql: string, params?: DbParam[]): Promise<T | undefined>;
  run(sql: string, params?: DbParam[]): Promise<number>;
  insert(sql: string, params?: DbParam[]): Promise<number>;
}

// ---------------------------------------------------------------------------
// Conversão de placeholders para PostgreSQL
// ---------------------------------------------------------------------------
function toPg(sql: string): string {
  let index = 0;
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          out += sql[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      index += 1;
      out += `$${index}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizeParams(params: DbParam[]): any[] {
  return params.map((value) => (value === undefined ? null : value));
}

// ---------------------------------------------------------------------------
// Clientes
// ---------------------------------------------------------------------------
let sqlite: DatabaseSync | null = null;
let pool: pg.Pool | null = null;

function sqliteDb(): DatabaseSync {
  if (sqlite) return sqlite;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  sqlite = new DatabaseSync(DB_PATH);
  sqlite.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 8000;
  `);
  return sqlite;
}

function pgPool(): pg.Pool {
  if (pool) return pool;
  pool = new pg.Pool({
    connectionString: DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX ?? 8),
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    // O addon do CobraPloy não usa SSL; defina DATABASE_SSL=1 se o seu provedor exigir.
    ssl: process.env.DATABASE_SSL === '1' ? { rejectUnauthorized: false } : undefined,
    options: PG_SCHEMA ? `-c search_path=${PG_SCHEMA}` : undefined,
  });
  pool.on('error', (error) => console.error('[cobra-light] erro no pool PostgreSQL:', error.message));
  return pool;
}

const sqliteExecutor: DbExecutor = {
  async query<T>(sql: string, params: DbParam[] = []) {
    return sqliteDb().prepare(sql).all(...normalizeParams(params)) as T[];
  },
  async get<T>(sql: string, params: DbParam[] = []) {
    return sqliteDb().prepare(sql).get(...normalizeParams(params)) as T | undefined;
  },
  async run(sql: string, params: DbParam[] = []) {
    const result = sqliteDb().prepare(sql).run(...normalizeParams(params));
    return Number(result.changes ?? 0);
  },
  async insert(sql: string, params: DbParam[] = []) {
    const result = sqliteDb().prepare(sql).run(...normalizeParams(params));
    return Number(result.lastInsertRowid);
  },
};

const pgExecutor: DbExecutor = {
  async query<T>(sql: string, params: DbParam[] = []) {
    const result = await pgPool().query(toPg(sql), normalizeParams(params));
    return result.rows as T[];
  },
  async get<T>(sql: string, params: DbParam[] = []) {
    const result = await pgPool().query(toPg(sql), normalizeParams(params));
    return result.rows[0] as T | undefined;
  },
  async run(sql: string, params: DbParam[] = []) {
    const result = await pgPool().query(toPg(sql), normalizeParams(params));
    return result.rowCount ?? 0;
  },
  async insert(sql: string, params: DbParam[] = []) {
    const text = toPg(sql).trim().replace(/;$/, '');
    const result = await pgPool().query(`${text} RETURNING id`, normalizeParams(params));
    return Number(result.rows[0]?.id);
  },
};

export const db: DbExecutor = {
  query: (sql, params) => (DB_MODE === 'postgres' ? pgExecutor : sqliteExecutor).query(sql, params),
  get: (sql, params) => (DB_MODE === 'postgres' ? pgExecutor : sqliteExecutor).get(sql, params),
  run: (sql, params) => (DB_MODE === 'postgres' ? pgExecutor : sqliteExecutor).run(sql, params),
  insert: (sql, params) => (DB_MODE === 'postgres' ? pgExecutor : sqliteExecutor).insert(sql, params),
};

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
function sqliteSchema(): void {
  const dbSync = sqliteDb();
  dbSync.exec(`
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
}

async function ensurePostgresSchema(): Promise<void> {
  const client = await pgPool().connect();
  try {
    if (PG_SCHEMA) await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(PG_SCHEMA)}`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        collected_at TEXT NOT NULL,
        source_updated_at TEXT,
        state_updated_at TEXT,
        municipalities_updated_at TEXT,
        neighborhoods_updated_at TEXT,
        customers_affected INTEGER NOT NULL,
        customers_total INTEGER NOT NULL,
        pct_with_power DOUBLE PRECISION NOT NULL,
        occurrences_count INTEGER NOT NULL,
        teams_count INTEGER NOT NULL,
        chi DOUBLE PRECISION NOT NULL,
        duration_hours DOUBLE PRECISION NOT NULL,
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
        pct_with_power DOUBLE PRECISION NOT NULL,
        chi DOUBLE PRECISION NOT NULL,
        duration_hours DOUBLE PRECISION NOT NULL,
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
        pct_impacted DOUBLE PRECISION NOT NULL,
        pct_with_power DOUBLE PRECISION NOT NULL,
        chi DOUBLE PRECISION NOT NULL,
        duration_hours DOUBLE PRECISION NOT NULL,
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
        duration_hours DOUBLE PRECISION,
        chi DOUBLE PRECISION NOT NULL,
        teams_count INTEGER NOT NULL,
        teams_json TEXT NOT NULL,
        status TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, number)
      );
      CREATE INDEX IF NOT EXISTS idx_occurrences_affected ON occurrences(snapshot_id, affected DESC);
      CREATE INDEX IF NOT EXISTS idx_occurrences_mun ON occurrences(snapshot_id, municipality_key);
      CREATE INDEX IF NOT EXISTS idx_occurrences_region ON occurrences(snapshot_id, municipality_key, neighborhood_key);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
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
        previous_value DOUBLE PRECISION,
        current_value DOUBLE PRECISION,
        delta DOUBLE PRECISION,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_snapshot ON events(snapshot_id);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

      CREATE TABLE IF NOT EXISTS collection_runs (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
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
  } finally {
    client.release();
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const ready: Promise<void> = (async () => {
  if (DB_MODE === 'postgres') await ensurePostgresSchema();
  else sqliteSchema();
})();

/** Aguarda a inicialização do banco/schema (as funções de consulta já fazem isso). */
export async function ensureDb(): Promise<void> {
  await ready;
}

// ---------------------------------------------------------------------------
// Helpers de consulta (sempre aguardam o schema estar pronto)
// ---------------------------------------------------------------------------
export async function dbQuery<T = Row>(sql: string, params: DbParam[] = []): Promise<T[]> {
  await ready;
  return db.query<T>(sql, params);
}

export async function dbGet<T = Row>(sql: string, params: DbParam[] = []): Promise<T | undefined> {
  await ready;
  return db.get<T>(sql, params);
}

export async function dbRun(sql: string, params: DbParam[] = []): Promise<number> {
  await ready;
  return db.run(sql, params);
}

export async function dbInsert(sql: string, params: DbParam[] = []): Promise<number> {
  await ready;
  return db.insert(sql, params);
}

export async function dbTx<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  await ready;
  if (DB_MODE === 'postgres') {
    const client = await pgPool().connect();
    const tx: DbExecutor = {
      async query<R>(sql: string, params: DbParam[] = []) {
        return (await client.query(toPg(sql), normalizeParams(params))).rows as R[];
      },
      async get<R>(sql: string, params: DbParam[] = []) {
        return (await client.query(toPg(sql), normalizeParams(params))).rows[0] as R | undefined;
      },
      async run(sql: string, params: DbParam[] = []) {
        return (await client.query(toPg(sql), normalizeParams(params))).rowCount ?? 0;
      },
      async insert(sql: string, params: DbParam[] = []) {
        const text = toPg(sql).trim().replace(/;$/, '');
        const result = await client.query(`${text} RETURNING id`, normalizeParams(params));
        return Number(result.rows[0]?.id);
      },
    };
    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  const dbSync = sqliteDb();
  const tx: DbExecutor = {
    async query<R>(sql: string, params: DbParam[] = []) {
      return dbSync.prepare(sql).all(...normalizeParams(params)) as R[];
    },
    async get<R>(sql: string, params: DbParam[] = []) {
      return dbSync.prepare(sql).get(...normalizeParams(params)) as R | undefined;
    },
    async run(sql: string, params: DbParam[] = []) {
      const result = dbSync.prepare(sql).run(...normalizeParams(params));
      return Number(result.changes ?? 0);
    },
    async insert(sql: string, params: DbParam[] = []) {
      const result = dbSync.prepare(sql).run(...normalizeParams(params));
      return Number(result.lastInsertRowid);
    },
  };
  dbSync.exec('BEGIN IMMEDIATE');
  try {
    const result = await fn(tx);
    dbSync.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      dbSync.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const row = await dbGet<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);
}

export async function getDatabaseInfo(): Promise<{ path: string; sizeBytes: number }> {
  await ready;
  if (DB_MODE === 'postgres') {
    let sizeBytes = 0;
    try {
      const row = await dbGet<{ n: string | number }>('SELECT pg_database_size(current_database()) AS n');
      sizeBytes = Number(row?.n ?? 0);
    } catch {
      sizeBytes = 0;
    }
    return { path: `PostgreSQL (${PG_SCHEMA || 'public'})`, sizeBytes };
  }
  let sizeBytes = 0;
  for (const suffix of ['', '-wal']) {
    try {
      sizeBytes += fs.statSync(DB_PATH + suffix).size;
    } catch {
      /* arquivo pode não existir */
    }
  }
  return { path: DB_PATH, sizeBytes };
}

export async function closeDatabase(): Promise<void> {
  try {
    if (sqlite) sqlite.close();
  } catch {
    /* ignore */
  }
  sqlite = null;
  try {
    if (pool) await pool.end();
  } catch {
    /* ignore */
  }
  pool = null;
}

export { fs };
