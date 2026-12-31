import fs from 'node:fs';
import { db, getSetting, DB_PATH } from './db';
import { ApiError } from './errors';
import { getGeoIndex } from './geo-index';
import { LIGHT_BASE_URL, LIGHT_PATHS } from './light';
import { getGeoStats } from './collector';
import { getCollectorState } from './scheduler';
import {
  deltaRegion,
  getFirstSnapshot,
  getLatestSnapshot,
  getOccurrencesForSnapshot,
  getPreviousSnapshot,
  getRegionRows,
  getSnapshot,
  listSnapshots,
  mapEvent,
  mapOccurrence,
  mapSnapshot,
  regionMetricsOf,
} from './repo';
import {
  situationKey,
  situationLabel,
  prettyName,
  normalizeText,
  occurrenceTypeLabel,
} from '../shared/normalize';
import {
  DEFAULT_THRESHOLDS,
  impactFor,
  validateThresholds,
  type ImpactThresholds,
} from '../shared/impact';
import type {
  DiffResponse,
  EventItem,
  EventsResponse,
  GeoCoverage,
  MetricDiff,
  Occurrence,
  OccurrenceChange,
  OccurrenceDetailResponse,
  OccurrenceDiff,
  OccurrencesResponse,
  OverviewResponse,
  RegionDiff,
  RegionMetrics,
  RegionRow,
  RegionsResponse,
  SeriesPoint,
  SeriesResponse,
  Snapshot,
  SystemResponse,
} from '../shared/types';

type Row = Record<string, any>;

export const RANGE_MS: Record<string, number> = {
  '1h': 3600_000,
  '6h': 6 * 3600_000,
  '12h': 12 * 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  '30d': 30 * 24 * 3600_000,
};

export function getThresholds(): ImpactThresholds {
  return validateThresholds(getSetting('impact_thresholds', DEFAULT_THRESHOLDS)) ?? DEFAULT_THRESHOLDS;
}

function applyThresholds(rows: RegionRow[], thresholds: ImpactThresholds): RegionRow[] {
  return rows.map((row) => ({ ...row, impact: impactFor(row.affected, thresholds) }));
}

function withComparison(current: RegionRow[], previous: RegionRow[] | null, thresholds: ImpactThresholds): RegionRow[] {
  const prevMap = new Map((previous ?? []).map((r) => [r.key, r]));
  return applyThresholds(current, thresholds).map((row) => {
    const before = prevMap.get(row.key) ?? null;
    return {
      ...row,
      compare: before ? regionMetricsOf(before) : null,
      delta: before ? deltaRegion(row, before) : null,
    };
  });
}

function downsample<T>(rows: T[], maxPoints: number): T[] {
  if (rows.length <= maxPoints || maxPoints < 2) return rows;
  const out: T[] = [];
  let lastIndex = -1;
  for (let i = 0; i < maxPoints; i++) {
    const index = Math.round((i * (rows.length - 1)) / (maxPoints - 1));
    if (index !== lastIndex) {
      out.push(rows[index]);
      lastIndex = index;
    }
  }
  return out;
}

export interface SeriesOptions {
  range?: string;
  fromId?: number | null;
  toId?: number | null;
  maxPoints?: number;
}

export function getSeries(options: SeriesOptions = {}): SeriesResponse {
  const range = options.range ?? '24h';
  const maxPoints = Math.min(Math.max(options.maxPoints ?? 400, 2), 2000);
  const to = options.toId ? getSnapshot(options.toId) : getLatestSnapshot();
  const empty: SeriesResponse = {
    range,
    points: [],
    snapshotsInRange: 0,
    first: null,
    last: null,
    stats: { minAffected: null, maxAffected: null, minOccurrences: null, maxOccurrences: null, avgIntervalSeconds: null },
  };
  if (!to) return empty;

  let rows: Snapshot[];
  if (options.fromId) {
    const from = getSnapshot(options.fromId);
    if (!from) throw new ApiError(404, 'Snapshot inicial não encontrado');
    if (from.id > to.id) throw new ApiError(400, 'O snapshot inicial deve ser anterior ao final');
    rows = (db.prepare('SELECT * FROM snapshots WHERE id >= ? AND id <= ? ORDER BY id ASC').all(from.id, to.id) as Row[]).map(mapSnapshot);
  } else if (range === 'all') {
    rows = (db.prepare('SELECT * FROM snapshots WHERE id <= ? ORDER BY id ASC').all(to.id) as Row[]).map(mapSnapshot);
  } else {
    const span = RANGE_MS[range];
    if (!span) throw new ApiError(400, 'Período inválido');
    const startIso = new Date(Date.parse(to.collectedAt) - span).toISOString();
    rows = (db.prepare('SELECT * FROM snapshots WHERE collected_at >= ? AND collected_at <= ? AND id <= ? ORDER BY id ASC').all(startIso, to.collectedAt, to.id) as Row[]).map(mapSnapshot);
  }

  if (!rows.length) {
    return { ...empty, last: to };
  }

  const points = downsample(
    rows.map<SeriesPoint>((row) => ({
      snapshotId: row.id,
      t: row.collectedAt,
      affected: row.customersAffected,
      occurrences: row.occurrencesCount,
      teams: row.teamsCount,
      chi: row.chi,
      pctWithPower: row.pctWithPower,
      durationHours: row.durationHours,
    })),
    maxPoints,
  );
  const affected = rows.map((r) => r.customersAffected);
  const occurrences = rows.map((r) => r.occurrencesCount);
  let avgIntervalSeconds: number | null = null;
  if (rows.length > 1) {
    const diffs: number[] = [];
    for (let i = 1; i < rows.length; i++) diffs.push((Date.parse(rows[i].collectedAt) - Date.parse(rows[i - 1].collectedAt)) / 1000);
    avgIntervalSeconds = diffs.reduce((s, d) => s + d, 0) / diffs.length;
  }

  return {
    range,
    points,
    snapshotsInRange: rows.length,
    first: rows[0],
    last: rows[rows.length - 1],
    stats: {
      minAffected: Math.min(...affected),
      maxAffected: Math.max(...affected),
      minOccurrences: Math.min(...occurrences),
      maxOccurrences: Math.max(...occurrences),
      avgIntervalSeconds,
    },
  };
}

export function getOverview(): OverviewResponse {
  const latest = getLatestSnapshot();
  if (!latest) throw new ApiError(404, 'Ainda não há coletas. Aguarde a primeira coleta ou execute npm run collect.');
  const previous = getPreviousSnapshot(latest.id);
  const thresholds = getThresholds();

  let historyResponse = getSeries({ range: '24h', toId: latest.id, maxPoints: 240 });
  if (historyResponse.points.length < 2) historyResponse = getSeries({ range: 'all', toId: latest.id, maxPoints: 240 });

  const currentMun = getRegionRows(latest.id, 'municipality');
  const prevMun = previous ? getRegionRows(previous.id, 'municipality') : null;
  const currentNei = getRegionRows(latest.id, 'neighborhood');
  const prevNei = previous ? getRegionRows(previous.id, 'neighborhood') : null;
  const municipalities = withComparison(currentMun, prevMun, thresholds);
  const neighborhoods = withComparison(currentNei, prevNei, thresholds);
  const topNeighborhoods = [...neighborhoods]
    .sort((a, b) => b.affected - a.affected || b.occurrences - a.occurrences)
    .slice(0, 8);

  const topOccurrences = getOccurrencesForSnapshot(latest.id, 8);

  const recentEvents = (db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 8').all() as Row[]).map(mapEvent);

  const situationRows = db
    .prepare('SELECT situation, COUNT(*) AS count, COALESCE(SUM(affected), 0) AS affected FROM occurrences WHERE snapshot_id = ? GROUP BY situation ORDER BY count DESC')
    .all(latest.id) as Row[];
  const situationBreakdown = situationRows.map((row) => ({
    situation: situationLabel(row.situation),
    situationKey: situationKey(row.situation),
    count: Number(row.count),
    affected: Number(row.affected),
  }));

  const agingRows = db
    .prepare(`
      SELECT bucket, COUNT(*) AS count, COALESCE(SUM(affected), 0) AS affected FROM (
        SELECT affected, CASE
          WHEN duration_hours IS NULL THEN 'Sem duração'
          WHEN duration_hours < 1 THEN 'Até 1h'
          WHEN duration_hours < 6 THEN '1h a 6h'
          WHEN duration_hours < 24 THEN '6h a 24h'
          WHEN duration_hours < 72 THEN '24h a 72h'
          ELSE 'Mais de 72h'
        END AS bucket
        FROM occurrences WHERE snapshot_id = ?
      ) GROUP BY bucket
    `)
    .all(latest.id) as Row[];
  const bucketOrder = ['Até 1h', '1h a 6h', '6h a 24h', '24h a 72h', 'Mais de 72h', 'Sem duração'];
  const aging = agingRows
    .map((row) => ({ bucket: String(row.bucket), count: Number(row.count), affected: Number(row.affected) }))
    .sort((a, b) => bucketOrder.indexOf(a.bucket) - bucketOrder.indexOf(b.bucket));

  return {
    snapshot: latest,
    previous,
    baselineForDelta: previous,
    history: historyResponse.points,
    municipalities,
    topNeighborhoods,
    topOccurrences,
    recentEvents,
    situationBreakdown,
    aging,
    coverage: getGeoStats(),
    collector: getCollectorState(),
    thresholds,
  };
}

export interface RegionOptions {
  snapshotId?: number | null;
  compareId?: number | null;
  compareMode?: 'previous' | 'first' | 'none';
}

function resolveCompare(current: Snapshot, options: RegionOptions): Snapshot | null {
  if (options.compareMode === 'none') return null;
  if (options.compareId) {
    const snap = getSnapshot(options.compareId);
    if (!snap) throw new ApiError(404, 'Snapshot de comparação não encontrado');
    return snap;
  }
  if (options.compareMode === 'first') return getFirstSnapshot();
  return getPreviousSnapshot(current.id);
}

export function getRegions(level: 'municipality' | 'neighborhood', options: RegionOptions = {}): RegionsResponse {
  const current = options.snapshotId ? getSnapshot(options.snapshotId) : getLatestSnapshot();
  if (!current) throw new ApiError(404, 'Ainda não há coletas.');
  const compare = resolveCompare(current, options);
  const thresholds = getThresholds();
  const currentRows = getRegionRows(current.id, level);
  const compareRows = compare ? getRegionRows(compare.id, level) : null;
  const regions = withComparison(currentRows, compareRows, thresholds);
  return {
    level,
    snapshot: current,
    compareSnapshot: compare,
    regions,
    totals: {
      regions: regions.length,
      affected: regions.reduce((s, r) => s + r.affected, 0),
      occurrences: regions.reduce((s, r) => s + r.occurrences, 0),
      teams: regions.reduce((s, r) => s + r.teams, 0),
      clients: level === 'municipality' ? regions.reduce((s, r) => s + r.clients, 0) : 0,
      chi: regions.reduce((s, r) => s + r.chi, 0),
    },
  };
}

export function getRegionDetail(level: 'municipality' | 'neighborhood', key: string, options: RegionOptions = {}): import('../shared/types').RegionDetailResponse {
  const current = options.snapshotId ? getSnapshot(options.snapshotId) : getLatestSnapshot();
  if (!current) throw new ApiError(404, 'Ainda não há coletas.');
  const compare = resolveCompare(current, options);
  const thresholds = getThresholds();
  const currentRows = getRegionRows(current.id, level);
  const target = currentRows.find((r) => r.key === key);
  if (!target) throw new ApiError(404, 'Região não encontrada nesta coleta');
  const compareRows = compare ? getRegionRows(compare.id, level) : [];
  const [region] = withComparison([target], compareRows, thresholds);

  const historyRows = (
    level === 'municipality'
      ? db.prepare(`
          SELECT m.snapshot_id, s.collected_at AS t, m.affected, m.occurrences, m.teams, m.chi
          FROM municipalities m JOIN snapshots s ON s.id = m.snapshot_id
          WHERE m.municipality_key = ? AND m.snapshot_id <= ? ORDER BY m.snapshot_id ASC
        `).all(key, current.id)
      : db.prepare(`
          SELECT n.snapshot_id, s.collected_at AS t, n.affected, n.occurrences, n.teams, n.chi
          FROM neighborhoods n JOIN snapshots s ON s.id = n.snapshot_id
          WHERE n.region_key = ? AND n.snapshot_id <= ? ORDER BY n.snapshot_id ASC
        `).all(key, current.id)
  ) as Row[];

  const history = downsample(historyRows, 240).map((row) => ({
    snapshotId: Number(row.snapshot_id),
    t: String(row.t),
    affected: Number(row.affected),
    occurrences: Number(row.occurrences),
    teams: Number(row.teams),
    chi: Number(row.chi),
  }));

  let occurrences: Occurrence[];
  if (level === 'municipality') {
    occurrences = (db.prepare('SELECT * FROM occurrences WHERE snapshot_id = ? AND municipality_key = ? ORDER BY affected DESC, chi DESC LIMIT 50').all(current.id, target.municipalityKey) as Row[]).map(mapOccurrence);
  } else {
    occurrences = (db.prepare('SELECT * FROM occurrences WHERE snapshot_id = ? AND municipality_key = ? AND neighborhood_key = ? ORDER BY affected DESC, chi DESC LIMIT 50').all(current.id, target.municipalityKey, target.key) as Row[]).map(mapOccurrence);
  }

  return { level, region, history, occurrences, compareSnapshot: compare };
}

// ---------------------------------------------------------------------------
// Ocorrências
// ---------------------------------------------------------------------------

export interface OccurrenceQuery {
  snapshotId?: number | null;
  q?: string;
  municipality?: string;
  neighborhood?: string;
  situation?: string;
  type?: string;
  team?: 'any' | 'with' | 'without';
  minAffected?: number | null;
  sort?: string;
  order?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

function buildOccurrenceFilter(query: OccurrenceQuery, snapshotId: number): { where: string; params: Array<string | number> } {
  const clauses: string[] = ['snapshot_id = ?'];
  const params: Array<string | number> = [snapshotId];
  if (query.q?.trim()) {
    const like = `%${escapeLike(query.q.trim())}%`;
    clauses.push("(number LIKE ? ESCAPE '\\' OR municipality LIKE ? ESCAPE '\\' OR neighborhood LIKE ? ESCAPE '\\' OR teams_json LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like);
  }
  if (query.municipality) {
    clauses.push('municipality_key = ?');
    params.push(query.municipality);
  }
  if (query.neighborhood) {
    clauses.push('neighborhood_key = ?');
    params.push(query.neighborhood);
  }
  if (query.situation) {
    clauses.push("UPPER(REPLACE(TRIM(situation), ' ', '_')) = ?");
    params.push(normalizeText(query.situation).replace(/\s+/g, '_'));
  }
  if (query.type) {
    clauses.push("UPPER(REPLACE(TRIM(type), ' ', '_')) = ?");
    params.push(normalizeText(query.type).replace(/\s+/g, '_'));
  }
  if (query.team === 'with') clauses.push('teams_count > 0');
  if (query.team === 'without') clauses.push('teams_count = 0');
  if (query.minAffected !== null && query.minAffected !== undefined && Number.isFinite(query.minAffected)) {
    clauses.push('affected >= ?');
    params.push(Math.max(0, Math.round(query.minAffected)));
  }
  return { where: clauses.join(' AND '), params };
}

const OCCURRENCE_SORTS: Record<string, { col: string; extra: string }> = {
  affected: { col: 'affected', extra: ', chi DESC, number ASC' },
  duration: { col: '(duration_hours IS NULL), duration_hours', extra: ', affected DESC' },
  reported: { col: '(reported_at IS NULL), reported_at', extra: ', affected DESC' },
  chi: { col: 'chi', extra: ', affected DESC' },
  number: { col: 'number', extra: '' },
};

export function getOccurrences(query: OccurrenceQuery = {}): OccurrencesResponse {
  const snapshot = query.snapshotId ? getSnapshot(query.snapshotId) : getLatestSnapshot();
  if (!snapshot) throw new ApiError(404, 'Ainda não há coletas.');
  const page = Math.max(1, Math.round(query.page ?? 1));
  const pageSize = Math.min(5000, Math.max(1, Math.round(query.pageSize ?? 25)));
  const sort = OCCURRENCE_SORTS[query.sort ?? 'affected'] ?? OCCURRENCE_SORTS.affected;
  const dir = query.order === 'asc' ? 'ASC' : 'DESC';
  const { where, params } = buildOccurrenceFilter(query, snapshot.id);

  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM occurrences WHERE ${where}`).get(...params) as Row).n);
  const summaryRow = db.prepare(`
    SELECT COALESCE(SUM(affected),0) AS affected,
           COALESCE(SUM(CASE WHEN teams_count > 0 THEN 1 ELSE 0 END),0) AS with_teams,
           COALESCE(SUM(CASE WHEN teams_count = 0 THEN 1 ELSE 0 END),0) AS without_teams,
           COALESCE(SUM(teams_count),0) AS teams
    FROM occurrences WHERE ${where}
  `).get(...params) as Row;

  const rows = db.prepare(`
    SELECT * FROM occurrences WHERE ${where}
    ORDER BY ${sort.col} ${dir}${sort.extra} LIMIT ? OFFSET ?
  `).all(...params, pageSize, (page - 1) * pageSize) as Row[];

  const munFacets = db.prepare(`
    SELECT municipality_key AS key, MIN(municipality) AS name, COUNT(*) AS count
    FROM occurrences WHERE snapshot_id = ? GROUP BY municipality_key ORDER BY count DESC, name ASC
  `).all(snapshot.id) as Row[];
  const neiFacets = db.prepare(`
    SELECT neighborhood_key AS key, MIN(municipality_key) AS municipality_key, MIN(municipality) AS municipality,
           MIN(neighborhood) AS name, COUNT(*) AS count
    FROM occurrences WHERE snapshot_id = ? GROUP BY municipality_key, neighborhood_key ORDER BY name ASC
  `).all(snapshot.id) as Row[];
  const sitFacets = db.prepare('SELECT situation, COUNT(*) AS count FROM occurrences WHERE snapshot_id = ? GROUP BY situation ORDER BY count DESC').all(snapshot.id) as Row[];
  const typeFacets = db.prepare('SELECT type, COUNT(*) AS count FROM occurrences WHERE snapshot_id = ? GROUP BY type ORDER BY count DESC').all(snapshot.id) as Row[];

  return {
    items: rows.map(mapOccurrence),
    total,
    page,
    pageSize,
    snapshotId: snapshot.id,
    summary: {
      affected: Number(summaryRow.affected),
      withTeams: Number(summaryRow.with_teams),
      withoutTeams: Number(summaryRow.without_teams),
      teams: Number(summaryRow.teams),
    },
    facets: {
      municipalities: munFacets.map((r) => ({ key: String(r.key), name: String(r.name), count: Number(r.count) })),
      neighborhoods: neiFacets.map((r) => ({ key: String(r.key), name: String(r.name), municipalityKey: String(r.municipality_key), municipality: String(r.municipality), count: Number(r.count) })),
      situations: sitFacets.map((r) => ({ key: situationKey(r.situation), count: Number(r.count) })),
      types: typeFacets.map((r) => ({ key: normalizeText(r.type).replace(/\s+/g, '_'), count: Number(r.count) })),
    },
  };
}

export function getOccurrenceDetail(number: string, snapshotId?: number | null): OccurrenceDetailResponse {
  const requested = snapshotId ? getSnapshot(snapshotId) : getLatestSnapshot();
  if (!requested) throw new ApiError(404, 'Ainda não há coletas.');
  const rows = db.prepare(`
    SELECT o.*, s.collected_at AS seen_at FROM occurrences o
    JOIN snapshots s ON s.id = o.snapshot_id
    WHERE o.number = ? AND o.snapshot_id <= ? ORDER BY o.snapshot_id ASC
  `).all(number, requested.id) as Row[];
  if (!rows.length) throw new ApiError(404, 'Ocorrência não encontrada neste histórico');
  const currentRow = [...rows].reverse().find((r) => Number(r.snapshot_id) === requested.id) ?? rows[rows.length - 1];
  const occurrence = { ...mapOccurrence(currentRow), firstSeenAt: String(rows[0].seen_at), lastSeenAt: String(currentRow.seen_at) };
  const history = downsample(
    rows.map((r) => ({
      snapshotId: Number(r.snapshot_id),
      t: String(r.seen_at),
      affected: Number(r.affected),
      situation: String(r.situation),
      teamsCount: Number(r.teams_count),
      teams: (() => {
        try {
          return JSON.parse(String(r.teams_json ?? '[]')) as string[];
        } catch {
          return [];
        }
      })(),
      durationHours: r.duration_hours === null ? null : Number(r.duration_hours),
      chi: Number(r.chi),
    })),
    200,
  );
  const events = (db.prepare('SELECT * FROM events WHERE occurrence_number = ? ORDER BY id DESC LIMIT 40').all(number) as Row[]).map(mapEvent);
  return {
    occurrence,
    active: Number(currentRow.snapshot_id) === requested.id,
    firstSeenAt: String(rows[0].seen_at),
    lastSeenAt: String(currentRow.seen_at),
    appearances: rows.length,
    history,
    events,
  };
}

// ---------------------------------------------------------------------------
// Eventos / linha do tempo
// ---------------------------------------------------------------------------

export const EVENT_CATEGORIES: Record<string, string[]> = {
  all: [],
  new: ['occurrence_new'],
  closed: ['occurrence_closed'],
  status: ['occurrence_status'],
  affected: ['occurrence_affected_up', 'occurrence_affected_down'],
  teams: ['occurrence_teams_up', 'occurrence_teams_down', 'occurrence_teams_reassigned'],
  region: ['region_better', 'region_worse'],
  state: ['state_change'],
};

export interface EventQuery {
  limit?: number;
  beforeId?: number | null;
  category?: string;
  severity?: string;
}

export function getEvents(query: EventQuery = {}): EventsResponse {
  const category = query.category && EVENT_CATEGORIES[query.category] ? query.category : 'all';
  const types = EVENT_CATEGORIES[category];
  const limit = Math.min(200, Math.max(1, Math.round(query.limit ?? 40)));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (types.length) {
    clauses.push(`type IN (${types.map(() => '?').join(',')})`);
    params.push(...types);
  }
  if (query.severity && ['positive', 'negative', 'neutral', 'info'].includes(query.severity)) {
    clauses.push('severity = ?');
    params.push(query.severity);
  }
  const baseWhere = clauses.length ? clauses.join(' AND ') : '1=1';
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM events WHERE ${baseWhere}`).get(...params) as Row).n);

  const pageClauses = [...clauses];
  const pageParams = [...params];
  if (query.beforeId) {
    pageClauses.push('id < ?');
    pageParams.push(query.beforeId);
  }
  const pageWhere = pageClauses.length ? pageClauses.join(' AND ') : '1=1';
  const rows = db.prepare(`SELECT * FROM events WHERE ${pageWhere} ORDER BY id DESC LIMIT ?`).all(...pageParams, limit + 1) as Row[];
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(mapEvent);

  const sevRows = db.prepare(`SELECT severity, COUNT(*) AS n FROM events WHERE ${baseWhere} GROUP BY severity`).all(...params) as Row[];
  const counts = { positive: 0, negative: 0, neutral: 0, info: 0 };
  for (const row of sevRows) {
    if (row.severity in counts) counts[row.severity as keyof typeof counts] = Number(row.n);
  }

  const typeRows = db.prepare('SELECT type, COUNT(*) AS n FROM events GROUP BY type').all() as Row[];
  const typeCounts = new Map(typeRows.map((r) => [String(r.type), Number(r.n)]));
  const categories: Record<string, number> = {};
  for (const [key, list] of Object.entries(EVENT_CATEGORIES)) {
    categories[key] = list.length ? list.reduce((sum, t) => sum + (typeCounts.get(t) ?? 0), 0) : [...typeCounts.values()].reduce((s, n) => s + n, 0);
  }

  return { items, total, hasMore, nextBefore: hasMore ? items[items.length - 1].id : null, counts, categories };
}

// ---------------------------------------------------------------------------
// Diff entre duas fotografias
// ---------------------------------------------------------------------------

function makeMetric(key: string, label: string, unit: string, before: number, after: number, higherIsBetter: boolean): MetricDiff {
  const delta = Number((after - before).toFixed(4));
  const deltaPct = before !== 0 ? (delta / Math.abs(before)) * 100 : null;
  const tone: MetricDiff['tone'] = delta === 0 ? 'neutral' : (delta > 0) === higherIsBetter ? 'positive' : 'negative';
  return { key, label, unit, before, after, delta, deltaPct, higherIsBetter, tone };
}

const SIT_ORDER: Record<string, number> = { EM_PREPARACAO: 1, EM_DESLOCAMENTO: 2, EM_EXECUCAO: 3, CONCLUIDA: 4, NORMALIZADA: 4, ENCERRADA: 4 };

function teamLabel(o: Occurrence): string {
  return o.teams.length ? `${o.teams.length} (${o.teams.join(', ')})` : 'Sem equipe';
}

function compareOccurrences(before: Occurrence, current: Occurrence): OccurrenceChange[] {
  const changes: OccurrenceChange[] = [];
  if (situationKey(before.situation) !== situationKey(current.situation)) {
    const progressed = (SIT_ORDER[situationKey(current.situation)] ?? 0) > (SIT_ORDER[situationKey(before.situation)] ?? 0);
    changes.push({ field: 'situation', label: 'Situação', from: situationLabel(before.situation), to: situationLabel(current.situation), delta: null, tone: progressed ? 'positive' : 'negative' });
  }
  if (before.affected !== current.affected) {
    const delta = current.affected - before.affected;
    changes.push({ field: 'affected', label: 'Clientes afetados', from: before.affected, to: current.affected, delta, tone: delta > 0 ? 'negative' : 'positive' });
  }
  const beforeTeams = [...before.teams].sort().join(',');
  const afterTeams = [...current.teams].sort().join(',');
  if (before.teamsCount !== current.teamsCount || beforeTeams !== afterTeams) {
    const delta = current.teamsCount - before.teamsCount;
    changes.push({
      field: 'teams', label: 'Equipes', from: teamLabel(before), to: teamLabel(current), delta,
      tone: delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'neutral',
    });
  }
  if (before.type !== current.type) {
    changes.push({ field: 'type', label: 'Tipo', from: occurrenceTypeLabel(before.type), to: occurrenceTypeLabel(current.type), delta: null, tone: 'neutral' });
  }
  if (before.status !== current.status) {
    changes.push({ field: 'status', label: 'Status', from: before.status, to: current.status, delta: null, tone: 'neutral' });
  }
  return changes;
}

function buildRegionDiff(level: 'municipality' | 'neighborhood', beforeRows: RegionRow[], afterRows: RegionRow[]): RegionDiff[] {
  const beforeMap = new Map(beforeRows.map((r) => [r.key, r]));
  const afterMap = new Map(afterRows.map((r) => [r.key, r]));
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const out: RegionDiff[] = [];
  for (const key of keys) {
    const before = beforeMap.get(key) ?? null;
    const after = afterMap.get(key) ?? null;
    const delta = before && after ? deltaRegion(after, before) : null;
    let direction: RegionDiff['direction'];
    if (!before) direction = 'new';
    else if (!after) direction = 'gone';
    else if (delta!.affected < 0) direction = 'improved';
    else if (delta!.affected > 0) direction = 'worsened';
    else if (delta!.occurrences < 0) direction = 'improved';
    else if (delta!.occurrences > 0) direction = 'worsened';
    else direction = 'stable';
    out.push({
      level,
      key,
      name: (after ?? before)!.name,
      municipality: level === 'neighborhood' ? (after ?? before)!.municipality : null,
      before: before ? regionMetricsOf(before) : null,
      after: after ? regionMetricsOf(after) : null,
      delta,
      direction,
    });
  }
  return out.sort((a, b) => (Math.abs(b.delta?.affected ?? 0) - Math.abs(a.delta?.affected ?? 0)) || (Math.abs(b.delta?.occurrences ?? 0) - Math.abs(a.delta?.occurrences ?? 0)) || a.name.localeCompare(b.name));
}

export function getDiff(fromId?: number | null, toId?: number | null): DiffResponse {
  const to = toId ? getSnapshot(toId) : getLatestSnapshot();
  if (!to) throw new ApiError(404, 'Ainda não há coletas.');
  const from = fromId ? getSnapshot(fromId) : getPreviousSnapshot(to.id);
  if (!from) throw new ApiError(400, 'É necessário pelo menos duas coletas para comparar. A primeira coleta é a linha de base.');
  if (from.id === to.id) throw new ApiError(400, 'Escolha duas coletas diferentes para comparar.');
  if (from.id > to.id) throw new ApiError(400, 'A coleta inicial deve ser anterior à coleta final.');

  const state: MetricDiff[] = [
    makeMetric('affected', 'Clientes sem energia', 'clientes', from.customersAffected, to.customersAffected, false),
    makeMetric('pctWithPower', 'Clientes com energia', '%', from.pctWithPower, to.pctWithPower, true),
    makeMetric('occurrences', 'Ocorrências ativas', 'ocorrências', from.occurrencesCount, to.occurrencesCount, false),
    makeMetric('teams', 'Equipes mobilizadas', 'equipes', from.teamsCount, to.teamsCount, true),
    makeMetric('chi', 'Índice CHI', 'CHI', from.chi, to.chi, false),
  ];

  const municipalities = buildRegionDiff('municipality', getRegionRows(from.id, 'municipality'), getRegionRows(to.id, 'municipality'));
  const neighborhoods = buildRegionDiff('neighborhood', getRegionRows(from.id, 'neighborhood'), getRegionRows(to.id, 'neighborhood'));

  const prevOcc = getOccurrencesForSnapshot(from.id);
  const curOcc = getOccurrencesForSnapshot(to.id);
  const prevMap = new Map(prevOcc.map((o) => [o.number, o]));
  const curMap = new Map(curOcc.map((o) => [o.number, o]));
  const fresh = curOcc.filter((o) => !prevMap.has(o.number)).sort((a, b) => b.affected - a.affected || a.number.localeCompare(b.number));
  const closed = prevOcc.filter((o) => !curMap.has(o.number)).sort((a, b) => b.affected - a.affected || a.number.localeCompare(b.number));
  const changed: OccurrenceDiff[] = [];
  for (const [number, current] of curMap) {
    const before = prevMap.get(number);
    if (!before) continue;
    const changes = compareOccurrences(before, current);
    if (!changes.length) continue;
    const hasNeg = changes.some((c) => c.tone === 'negative');
    const hasPos = changes.some((c) => c.tone === 'positive');
    changed.push({
      number,
      municipality: current.municipality,
      neighborhood: current.neighborhood,
      previous: before,
      current,
      changes,
      tone: hasNeg && hasPos ? 'mixed' : hasNeg ? 'negative' : hasPos ? 'positive' : 'neutral',
    });
  }
  const toneRank = { negative: 0, mixed: 1, positive: 2, neutral: 3 } as const;
  changed.sort((a, b) => toneRank[a.tone] - toneRank[b.tone] || Math.abs(b.current.affected - b.previous.affected) - Math.abs(a.current.affected - a.previous.affected) || a.number.localeCompare(b.number));

  const events = (db.prepare('SELECT * FROM events WHERE snapshot_id > ? AND snapshot_id <= ? ORDER BY id DESC LIMIT 150').all(from.id, to.id) as Row[]).map(mapEvent);

  return {
    from,
    to,
    state,
    municipalities,
    neighborhoods,
    occurrences: {
      new: fresh,
      closed,
      changed,
      counts: {
        new: fresh.length,
        closed: closed.length,
        changed: changed.length,
        unchanged: curMap.size - fresh.length - changed.length,
      },
    },
    events,
  };
}

// ---------------------------------------------------------------------------
// Sistema
// ---------------------------------------------------------------------------

export function getSystemInfo(): SystemResponse {
  const latest = getLatestSnapshot();
  const first = getFirstSnapshot();
  const geo = getGeoIndex();
  const thresholds = getThresholds();
  const runRows = db.prepare("SELECT * FROM collection_runs WHERE status != 'running' ORDER BY id DESC LIMIT 15").all() as Row[];
  const lastSuccess = db.prepare("SELECT * FROM collection_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1").get() as Row | undefined;
  let meta: { sources?: Array<Record<string, any>> } = {};
  try {
    meta = lastSuccess?.meta ? JSON.parse(String(lastSuccess.meta)) : {};
  } catch {
    meta = {};
  }
  const metaByKey = new Map((meta.sources ?? []).map((s) => [String(s.key), s]));

  const sourceDefs: Array<{ key: string; label: string; path: string; description: string; records: number | null; updatedAt: string | null }> = [
    { key: 'state', label: 'Totalizador do estado', path: LIGHT_PATHS.state, description: 'Visão agregada da concessão no Rio de Janeiro.', records: 1, updatedAt: latest?.stateUpdatedAt ?? null },
    { key: 'municipalities', label: 'Ocorrências por município', path: LIGHT_PATHS.municipalities, description: 'Totais e ocorrências detalhadas por município.', records: latest ? Number((db.prepare('SELECT COUNT(*) AS n FROM municipalities WHERE snapshot_id = ?').get(latest.id) as Row).n) : null, updatedAt: latest?.municipalitiesUpdatedAt ?? null },
    { key: 'neighborhoods', label: 'Ocorrências por bairro', path: LIGHT_PATHS.neighborhoods, description: 'Totais e ocorrências por bairro.', records: latest ? Number((db.prepare('SELECT COUNT(*) AS n FROM neighborhoods WHERE snapshot_id = ?').get(latest.id) as Row).n) : null, updatedAt: latest?.neighborhoodsUpdatedAt ?? null },
  ];

  const sources: SystemResponse['sources'] = sourceDefs.map((def) => {
    const stored = metaByKey.get(def.key);
    return {
      key: def.key,
      label: def.label,
      url: `${LIGHT_BASE_URL}${def.path}`,
      description: def.description,
      latencyMs: stored && typeof stored.latencyMs === 'number' ? stored.latencyMs : null,
      bytes: stored && typeof stored.bytes === 'number' ? stored.bytes : null,
      ok: Boolean(lastSuccess) && (!stored || stored.ok !== false),
      updatedAt: def.updatedAt,
      records: def.records,
    };
  });
  let geoBytes: number | null = null;
  try {
    geoBytes = fs.statSync(geo.path).size;
  } catch {
    geoBytes = null;
  }
  sources.push({
    key: 'geo',
    label: 'Geometria dos bairros (GeoJSON)',
    url: `${LIGHT_BASE_URL}${LIGHT_PATHS.geo}`,
    description: 'Polígonos oficiais dos bairros, normalizados e simplificados para o mapa.',
    latencyMs: null,
    bytes: geoBytes,
    ok: geo.exists,
    updatedAt: geo.generatedAt,
    records: geo.featureCount,
  });

  let dbSizeBytes = 0;
  for (const suffix of ['', '-wal']) {
    try {
      dbSizeBytes += fs.statSync(DB_PATH + suffix).size;
    } catch {
      /* arquivo pode não existir */
    }
  }

  const count = (sql: string, ...params: Array<string | number>): number => Number((db.prepare(sql).get(...params) as Row).n);
  const latestId = latest?.id ?? -1;

  return {
    collector: getCollectorState(),
    latest,
    first,
    counts: {
      snapshots: count('SELECT COUNT(*) AS n FROM snapshots'),
      occurrenceRows: count('SELECT COUNT(*) AS n FROM occurrences'),
      events: count('SELECT COUNT(*) AS n FROM events'),
      positiveEvents: count("SELECT COUNT(*) AS n FROM events WHERE severity = 'positive'"),
      negativeEvents: count("SELECT COUNT(*) AS n FROM events WHERE severity = 'negative'"),
      municipalities: count('SELECT COUNT(*) AS n FROM municipalities WHERE snapshot_id = ?', latestId),
      neighborhoods: count('SELECT COUNT(*) AS n FROM neighborhoods WHERE snapshot_id = ?', latestId),
      geoPolygons: geo.polygons,
    },
    database: { path: DB_PATH, sizeBytes: dbSizeBytes },
    sources,
    runs: runRows.map((row) => ({
      id: Number(row.id),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ?? null,
      status: String(row.status),
      durationMs: Number(row.duration_ms ?? 0),
      snapshotId: row.snapshot_id === null || row.snapshot_id === undefined ? null : Number(row.snapshot_id),
      error: row.error ?? null,
      trigger: String(row.trigger ?? 'auto'),
    })),
    coverage: getGeoStats(),
    thresholds,
    intervalSeconds: getCollectorState().intervalSeconds,
  };
}

/** Lista enxuta de coletas para seletores de comparação e viagem no tempo. */
export function getSnapshotOptions(limit = 300): Array<Pick<Snapshot, 'id' | 'collectedAt' | 'sourceUpdatedAt' | 'customersAffected' | 'occurrencesCount' | 'teamsCount' | 'chi' | 'pctWithPower' | 'durationMs'>> {
  return listSnapshots(limit).map((s) => ({
    id: s.id,
    collectedAt: s.collectedAt,
    sourceUpdatedAt: s.sourceUpdatedAt,
    customersAffected: s.customersAffected,
    occurrencesCount: s.occurrencesCount,
    teamsCount: s.teamsCount,
    chi: s.chi,
    pctWithPower: s.pctWithPower,
    durationMs: s.durationMs,
  }));
}

export { prettyName };
