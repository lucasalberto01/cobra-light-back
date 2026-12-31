import './env';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { db, getSetting, setSetting, transaction } from './db';
import { fetchLightBundle } from './light';
import { buildNormalizedSnapshot } from './transform';
import { buildEvents, regionSnapshotFromNormalized, type NewEvent } from './diff';
import { getGeoIndex } from './geo-index';
import {
  getLatestSnapshot,
  getOccurrencesForSnapshot,
  getRegionRows,
  mapSnapshot,
  regionMetricsOf,
} from './repo';
import type { Snapshot } from '../shared/types';

export interface CollectResult {
  snapshot: Snapshot;
  events: number;
  durationMs: number;
  runId: number;
  trigger: string;
  first: boolean;
}

let inFlight: Promise<CollectResult> | null = null;

/** Executa uma coleta. Chamadas concorrentes compartilham a mesma promise. */
export function collectOnce(trigger: 'auto' | 'manual' | 'startup' | 'cli' = 'auto'): Promise<CollectResult> {
  if (inFlight) return inFlight;
  inFlight = doCollect(trigger).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

function insertEvents(snapshotId: number, createdAt: string, events: NewEvent[]): void {
  if (!events.length) return;
  const stmt = db.prepare(`
    INSERT INTO events (
      snapshot_id, created_at, type, severity, scope, entity_key, entity_name,
      occurrence_number, municipality, neighborhood, title, description,
      metric, previous_value, current_value, delta, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const e of events) {
    stmt.run(
      snapshotId,
      createdAt,
      e.type,
      e.severity,
      e.scope,
      e.entityKey,
      e.entityName,
      e.occurrenceNumber,
      e.municipality,
      e.neighborhood,
      e.title,
      e.description,
      e.metric,
      e.previousValue,
      e.currentValue,
      e.delta,
      e.metadata ? JSON.stringify(e.metadata) : null,
    );
  }
}

async function doCollect(trigger: string): Promise<CollectResult> {
  const t0 = performance.now();
  const startedAt = new Date().toISOString();
  const run = db
    .prepare('INSERT INTO collection_runs (started_at, status, trigger) VALUES (?, ?, ?)')
    .run(startedAt, 'running', trigger);
  const runId = Number(run.lastInsertRowid);

  try {
    const bundle = await fetchLightBundle();
    const collectedAt = new Date().toISOString();
    const normalized = buildNormalizedSnapshot(bundle, getGeoIndex(), collectedAt);
    const durationMs = Math.round(performance.now() - t0);

    const previous = getLatestSnapshot();
    let events: NewEvent[] = [];
    if (previous) {
      const prevOccurrences = getOccurrencesForSnapshot(previous.id);
      const prevMunicipalities = getRegionRows(previous.id, 'municipality');
      const prevNeighborhoods = getRegionRows(previous.id, 'neighborhood');
      events = buildEvents(previous, normalized, prevOccurrences, {
        municipalities: prevMunicipalities.map((r) => ({ key: r.key, name: r.name, municipality: r.municipality ?? '', affected: r.affected, occurrences: r.occurrences })),
        neighborhoods: prevNeighborhoods.map((r) => ({ key: r.key, name: r.name, municipality: r.municipality ?? '', affected: r.affected, occurrences: r.occurrences })),
      });
    }

    let snapshotId = 0;
    transaction(() => {
      const snap = db
        .prepare(`
          INSERT INTO snapshots (
            collected_at, source_updated_at, state_updated_at, municipalities_updated_at, neighborhoods_updated_at,
            customers_affected, customers_total, pct_with_power, occurrences_count, teams_count,
            chi, duration_hours, status, duration_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          normalized.collectedAt,
          normalized.sourceUpdatedAt,
          normalized.stateUpdatedAt,
          normalized.municipalitiesUpdatedAt,
          normalized.neighborhoodsUpdatedAt,
          normalized.customersAffected,
          normalized.customersTotal,
          normalized.pctWithPower,
          normalized.occurrencesCount,
          normalized.teamsCount,
          normalized.chi,
          normalized.durationHours,
          normalized.status,
          durationMs,
        );
      snapshotId = Number(snap.lastInsertRowid);

      const insMun = db.prepare(`
        INSERT INTO municipalities (
          snapshot_id, municipality_key, municipality, occurrences, affected, clients,
          pct_with_power, chi, duration_hours, teams, status, source_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const m of normalized.municipalities) {
        insMun.run(snapshotId, m.key, m.name, m.occurrences, m.affected, m.clients, m.pctWithPower, m.chi, m.durationHours, m.teams, m.status, m.sourceUpdatedAt);
      }

      const insNei = db.prepare(`
        INSERT INTO neighborhoods (
          snapshot_id, region_key, geo_key, municipality_key, municipality, neighborhood,
          occurrences, affected, clients, pct_impacted, pct_with_power, chi, duration_hours,
          teams, status, source_updated_at, matched
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const n of normalized.neighborhoods) {
        insNei.run(
          snapshotId, n.key, n.geoKey ?? null, n.municipalityKey, n.municipality, n.name,
          n.occurrences, n.affected, n.clients, n.pctImpacted, n.pctWithPower, n.chi,
          n.durationHours, n.teams, n.status, n.sourceUpdatedAt, n.matched ? 1 : 0,
        );
      }

      const insOcc = db.prepare(`
        INSERT INTO occurrences (
          snapshot_id, number, municipality_key, municipality, neighborhood_key, neighborhood,
          type, situation, affected, reported_at, duration_hours, chi, teams_count, teams_json, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const o of normalized.occurrences) {
        insOcc.run(
          snapshotId, o.number, o.municipalityKey, o.municipality, o.neighborhoodKey, o.neighborhood,
          o.type, o.situation, o.affected, o.reportedAt, o.durationHours, o.chi,
          o.teamsCount, JSON.stringify(o.teams), o.status,
        );
      }

      insertEvents(snapshotId, normalized.collectedAt, events);

      const meta = {
        sources: bundle.sources,
        consistency: normalized.consistency,
        events: events.length,
      };
      db.prepare(`
        UPDATE collection_runs SET finished_at = ?, status = 'success', duration_ms = ?, snapshot_id = ?, meta = ?, error = NULL WHERE id = ?
      `).run(new Date().toISOString(), durationMs, snapshotId, JSON.stringify(meta), runId);

      const stats = getGeoStats();
      setSetting('geo_meta', stats);
    });

    const snapshot = mapSnapshot(db.prepare('SELECT * FROM snapshots WHERE id = ?').get(snapshotId) as Record<string, any>);
    return { snapshot, events: events.length, durationMs, runId, trigger, first: !previous };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.prepare(`
      UPDATE collection_runs SET finished_at = ?, status = 'error', duration_ms = ?, error = ? WHERE id = ?
    `).run(new Date().toISOString(), Math.round(performance.now() - t0), message.slice(0, 1000), runId);
    throw error;
  }
}

export function getGeoStats() {
  const geo = getGeoIndex();
  const latest = getLatestSnapshot();
  if (!latest) {
    return {
      apiNeighborhoods: 0, matchedNeighborhoods: 0, unmatchedNeighborhoods: 0,
      affectedTotal: 0, affectedCovered: 0, pctAffectedCovered: 0,
      occurrencesTotal: 0, occurrencesCovered: 0, polygons: geo.polygons, unmatched: [],
    };
  }
  const rows = getRegionRows(latest.id, 'neighborhood');
  const unmatchedRows = rows.filter((r) => !r.matched);
  const affectedTotal = rows.reduce((s, r) => s + r.affected, 0);
  const affectedCovered = rows.filter((r) => r.matched).reduce((s, r) => s + r.affected, 0);
  const occurrencesTotal = rows.reduce((s, r) => s + r.occurrences, 0);
  const occurrencesCovered = rows.filter((r) => r.matched).reduce((s, r) => s + r.occurrences, 0);
  return {
    apiNeighborhoods: rows.length,
    matchedNeighborhoods: rows.length - unmatchedRows.length,
    unmatchedNeighborhoods: unmatchedRows.length,
    affectedTotal,
    affectedCovered,
    pctAffectedCovered: affectedTotal > 0 ? (affectedCovered / affectedTotal) * 100 : 100,
    occurrencesTotal,
    occurrencesCovered,
    polygons: geo.polygons,
    unmatched: unmatchedRows
      .sort((a, b) => b.affected - a.affected)
      .slice(0, 30)
      .map((r) => ({ municipality: r.municipality ?? '', neighborhood: r.name, affected: r.affected, occurrences: r.occurrences })),
  };
}

/** Permite que a API e o agendador consultem o intervalo persistido. */
export function getIntervalSeconds(): number {
  const fallback = Math.max(15, Number(process.env.COLLECT_INTERVAL_SECONDS ?? 60));
  const stored = Number(getSetting('collect_interval_seconds', fallback));
  return Number.isFinite(stored) && stored >= 15 && stored <= 3600 ? Math.round(stored) : fallback;
}

// Execução via CLI: npm run collect
// O teste pelo nome do arquivo evita disparar a coleta ao importar o bundle dist-server/index.js.
const cliEntry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
const isCollectorCliFile = /(^|[\\/])collector\.(ts|js)$/.test(process.argv[1] ?? '');
if (isCollectorCliFile && cliEntry === import.meta.url) {
  collectOnce('cli')
    .then((result) => {
      console.log(
        `[cobra-light] coleta #${result.snapshot.id} concluída em ${result.durationMs} ms · ` +
          `${result.snapshot.customersAffected} clientes sem energia · ${result.snapshot.occurrencesCount} ocorrências · ${result.events} eventos` +
          (result.first ? ' (primeira coleta)' : ''),
      );
    })
    .catch((error) => {
      console.error('[cobra-light] falha na coleta:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
