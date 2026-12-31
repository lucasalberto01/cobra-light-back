import { dbGet, dbQuery } from './db';
import type { EventItem, Occurrence, RegionMetrics, RegionRow, Snapshot } from '../shared/types';
import { DEFAULT_THRESHOLDS, impactFor } from '../shared/impact';

type Row = Record<string, any>;

export function mapSnapshot(row: Row): Snapshot {
  return {
    id: Number(row.id),
    collectedAt: String(row.collected_at),
    sourceUpdatedAt: row.source_updated_at ?? null,
    stateUpdatedAt: row.state_updated_at ?? null,
    municipalitiesUpdatedAt: row.municipalities_updated_at ?? null,
    neighborhoodsUpdatedAt: row.neighborhoods_updated_at ?? null,
    customersAffected: Number(row.customers_affected),
    customersTotal: Number(row.customers_total),
    pctWithPower: Number(row.pct_with_power),
    occurrencesCount: Number(row.occurrences_count),
    teamsCount: Number(row.teams_count),
    chi: Number(row.chi),
    durationHours: Number(row.duration_hours),
    status: String(row.status),
    durationMs: Number(row.duration_ms),
  };
}

export function mapOccurrence(row: Row): Occurrence {
  let teams: string[] = [];
  try {
    teams = JSON.parse(String(row.teams_json ?? '[]'));
  } catch {
    teams = [];
  }
  return {
    number: String(row.number),
    municipality: String(row.municipality),
    municipalityKey: String(row.municipality_key),
    neighborhood: String(row.neighborhood),
    neighborhoodKey: String(row.neighborhood_key),
    type: String(row.type),
    situation: String(row.situation),
    situationKey: String(row.situation_key ?? normalizeSituation(row.situation)),
    affected: Number(row.affected),
    reportedAt: row.reported_at ?? null,
    durationHours: row.duration_hours === null || row.duration_hours === undefined ? null : Number(row.duration_hours),
    chi: Number(row.chi),
    teamsCount: Number(row.teams_count),
    teams,
    status: String(row.status),
  };
}

function normalizeSituation(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim()
    .replace(/\s+/g, '_');
}

export function mapRegionBase(row: Row, level: 'municipality' | 'neighborhood'): RegionRow {
  const affected = Number(row.affected);
  const clients = Number(row.clients);
  const pctImpacted = row.pct_impacted === undefined || row.pct_impacted === null
    ? (clients > 0 ? (affected / clients) * 100 : 0)
    : Number(row.pct_impacted);
  return {
    level,
    key: String(level === 'municipality' ? row.municipality_key : row.region_key),
    name: level === 'municipality' ? String(row.municipality ?? '') : String(row.neighborhood ?? ''),
    municipality: level === 'municipality' ? null : String(row.municipality),
    municipalityKey: String(row.municipality_key),
    geoKey: row.geo_key ? String(row.geo_key) : null,
    matched: Boolean(Number(row.matched ?? (level === 'municipality' ? 1 : 0))),
    occurrences: Number(row.occurrences),
    affected,
    clients,
    pctWithPower: Number(row.pct_with_power),
    pctImpacted,
    chi: Number(row.chi),
    durationHours: Number(row.duration_hours),
    teams: Number(row.teams),
    status: String(row.status),
    impact: impactFor(affected, DEFAULT_THRESHOLDS),
    delta: null,
    compare: null,
  };
}

export async function getSnapshot(id: number): Promise<Snapshot | null> {
  const row = await dbGet<Row>('SELECT * FROM snapshots WHERE id = ?', [id]);
  return row ? mapSnapshot(row) : null;
}

export async function getLatestSnapshot(): Promise<Snapshot | null> {
  const row = await dbGet<Row>('SELECT * FROM snapshots ORDER BY id DESC LIMIT 1');
  return row ? mapSnapshot(row) : null;
}

export async function getFirstSnapshot(): Promise<Snapshot | null> {
  const row = await dbGet<Row>('SELECT * FROM snapshots ORDER BY id ASC LIMIT 1');
  return row ? mapSnapshot(row) : null;
}

export async function getPreviousSnapshot(id: number): Promise<Snapshot | null> {
  const row = await dbGet<Row>('SELECT * FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 1', [id]);
  return row ? mapSnapshot(row) : null;
}

/**
 * Duas coletas seguidas podem ter exatamente os mesmos dados quando a Light ainda
 * não publicou uma nova atualização (o coletor continua fotografando o mesmo estado).
 * Nesse caso a coleta repetida não deve virar a base de comparação.
 */
export function snapshotsShareSourceData(a: Snapshot, b: Snapshot): boolean {
  const hasTimestamp = Boolean(a.stateUpdatedAt || a.municipalitiesUpdatedAt || a.neighborhoodsUpdatedAt);
  if (!hasTimestamp) return false;
  return (
    a.stateUpdatedAt === b.stateUpdatedAt &&
    a.municipalitiesUpdatedAt === b.municipalitiesUpdatedAt &&
    a.neighborhoodsUpdatedAt === b.neighborhoodsUpdatedAt &&
    a.customersAffected === b.customersAffected &&
    a.pctWithPower === b.pctWithPower &&
    a.occurrencesCount === b.occurrencesCount &&
    a.teamsCount === b.teamsCount &&
    a.chi === b.chi
  );
}

/** Última coleta anterior cuja fonte realmente mudou (ignora repetições idênticas). */
export async function getPreviousComparableSnapshot(current: Snapshot): Promise<Snapshot | null> {
  const rows = (await dbQuery<Row>('SELECT * FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 2000', [current.id])).map(mapSnapshot);
  for (const snap of rows) {
    if (!snapshotsShareSourceData(snap, current)) return snap;
  }
  return null;
}

export async function getSnapshotCount(): Promise<number> {
  const row = await dbGet<Row>('SELECT COUNT(*) AS n FROM snapshots');
  return Number(row?.n ?? 0);
}

export async function listSnapshots(limit = 5000, sinceIso?: string | null): Promise<Snapshot[]> {
  const rows = sinceIso
    ? await dbQuery<Row>('SELECT * FROM snapshots WHERE collected_at >= ? ORDER BY id DESC LIMIT ?', [sinceIso, limit])
    : await dbQuery<Row>('SELECT * FROM snapshots ORDER BY id DESC LIMIT ?', [limit]);
  return rows.map(mapSnapshot);
}

export async function getOccurrencesForSnapshot(snapshotId: number, limit?: number): Promise<Occurrence[]> {
  const rows = limit
    ? await dbQuery<Row>('SELECT * FROM occurrences WHERE snapshot_id = ? ORDER BY affected DESC, chi DESC LIMIT ?', [snapshotId, limit])
    : await dbQuery<Row>('SELECT * FROM occurrences WHERE snapshot_id = ?', [snapshotId]);
  return rows.map(mapOccurrence);
}

export async function getRegionRows(snapshotId: number, level: 'municipality' | 'neighborhood'): Promise<RegionRow[]> {
  if (level === 'municipality') {
    const rows = await dbQuery<Row>('SELECT * FROM municipalities WHERE snapshot_id = ? ORDER BY affected DESC, occurrences DESC', [snapshotId]);
    return rows.map((row) => mapRegionBase(row, 'municipality'));
  }
  const rows = await dbQuery<Row>('SELECT * FROM neighborhoods WHERE snapshot_id = ? ORDER BY affected DESC, occurrences DESC', [snapshotId]);
  return rows.map((row) => mapRegionBase(row, 'neighborhood'));
}

export function mapEvent(row: Row): EventItem {
  let metadata: Record<string, unknown> | null = null;
  try {
    metadata = row.metadata ? JSON.parse(String(row.metadata)) : null;
  } catch {
    metadata = null;
  }
  return {
    id: Number(row.id),
    snapshotId: Number(row.snapshot_id),
    createdAt: String(row.created_at),
    type: String(row.type),
    severity: String(row.severity) as EventItem['severity'],
    scope: String(row.scope) as EventItem['scope'],
    entityKey: row.entity_key ?? null,
    entityName: row.entity_name ?? null,
    occurrenceNumber: row.occurrence_number ?? null,
    municipality: row.municipality ?? null,
    neighborhood: row.neighborhood ?? null,
    title: String(row.title),
    description: String(row.description),
    metric: row.metric ?? null,
    previousValue: row.previous_value === null || row.previous_value === undefined ? null : Number(row.previous_value),
    currentValue: row.current_value === null || row.current_value === undefined ? null : Number(row.current_value),
    delta: row.delta === null || row.delta === undefined ? null : Number(row.delta),
    metadata,
  };
}

export function deltaRegion(current: RegionMetrics, previous: RegionMetrics | null | undefined): RegionRow['delta'] {
  if (!previous) return null;
  return {
    affected: current.affected - previous.affected,
    occurrences: current.occurrences - previous.occurrences,
    teams: current.teams - previous.teams,
    chi: current.chi - previous.chi,
    durationHours: current.durationHours - previous.durationHours,
    pctWithPower: current.pctWithPower - previous.pctWithPower,
    pctImpacted: current.pctImpacted - previous.pctImpacted,
  };
}

export function regionMetricsOf(row: RegionRow): RegionMetrics {
  return {
    occurrences: row.occurrences,
    affected: row.affected,
    clients: row.clients,
    pctWithPower: row.pctWithPower,
    pctImpacted: row.pctImpacted,
    chi: row.chi,
    durationHours: row.durationHours,
    teams: row.teams,
    status: row.status,
  };
}
