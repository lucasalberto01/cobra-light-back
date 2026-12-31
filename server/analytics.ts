import fs from 'node:fs';
import { dbGet, dbQuery, getSetting, getDatabaseInfo } from './db';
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
  getPreviousComparableSnapshot,
  getPreviousSnapshot,
  getRegionRows,
  getSnapshot,
  listSnapshots,
  mapEvent,
  mapOccurrence,
  mapSnapshot,
  regionMetricsOf,
  snapshotsShareSourceData,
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
  SnapshotChangeStats,
  SnapshotChangeStatus,
  SnapshotOption,
  SnapshotsResponse,
  SystemResponse,
  TeamActivityPoint,
  TeamActivityResponse,
  TeamDetailResponse,
  TeamsActivityPoint,
  TeamsActivityResponse,
  TeamMovement,
  TeamOccurrenceHistory,
  TeamPlace,
  TeamsResponse,
  TeamSummary,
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

export async function getThresholds(): Promise<ImpactThresholds> {
  return validateThresholds(await getSetting('impact_thresholds', DEFAULT_THRESHOLDS)) ?? DEFAULT_THRESHOLDS;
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
  /** Início e fim de uma janela personalizada (ISO 8601). Têm prioridade sobre `range`. */
  start?: string | null;
  end?: string | null;
  fromId?: number | null;
  toId?: number | null;
  maxPoints?: number;
}

export async function getSeries(options: SeriesOptions = {}): Promise<SeriesResponse> {
  const hasDateWindow = Boolean(options.start || options.end);
  const range = options.range ?? (hasDateWindow ? 'custom' : '24h');
  const maxPoints = Math.min(Math.max(options.maxPoints ?? 400, 2), 2000);
  const to = options.toId ? await getSnapshot(options.toId) : await getLatestSnapshot();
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
    const from = await getSnapshot(options.fromId);
    if (!from) throw new ApiError(404, 'Snapshot inicial não encontrado');
    if (from.id > to.id) throw new ApiError(400, 'O snapshot inicial deve ser anterior ao final');
    rows = (await dbQuery<Row>('SELECT * FROM snapshots WHERE id >= ? AND id <= ? ORDER BY id ASC', [from.id, to.id])).map(mapSnapshot);
  } else if (hasDateWindow) {
    const startMs = options.start ? Date.parse(options.start) : null;
    const endMs = options.end ? Date.parse(options.end) : null;
    if (options.start && !Number.isFinite(startMs)) throw new ApiError(400, 'Data inicial inválida');
    if (options.end && !Number.isFinite(endMs)) throw new ApiError(400, 'Data final inválida');
    if (startMs !== null && endMs !== null && startMs > endMs) throw new ApiError(400, 'A data inicial deve ser anterior à data final');
    const startIso = startMs !== null ? new Date(startMs).toISOString() : null;
    const endIso = endMs !== null ? new Date(endMs).toISOString() : to.collectedAt;
    rows = startIso
      ? (
          await dbQuery<Row>('SELECT * FROM snapshots WHERE collected_at >= ? AND collected_at <= ? AND id <= ? ORDER BY id ASC', [startIso, endIso, to.id])
        ).map(mapSnapshot)
      : (await dbQuery<Row>('SELECT * FROM snapshots WHERE collected_at <= ? AND id <= ? ORDER BY id ASC', [endIso, to.id])).map(mapSnapshot);
  } else if (range === 'all') {
    rows = (await dbQuery<Row>('SELECT * FROM snapshots WHERE id <= ? ORDER BY id ASC', [to.id])).map(mapSnapshot);
  } else {
    const span = RANGE_MS[range];
    if (!span) throw new ApiError(400, 'Período inválido');
    const startIso = new Date(Date.parse(to.collectedAt) - span).toISOString();
    rows = (await dbQuery<Row>('SELECT * FROM snapshots WHERE collected_at >= ? AND collected_at <= ? AND id <= ? ORDER BY id ASC', [startIso, to.collectedAt, to.id])).map(mapSnapshot);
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

export async function getOverview(): Promise<OverviewResponse> {
  const latest = await getLatestSnapshot();
  if (!latest) throw new ApiError(404, 'Ainda não há coletas. Aguarde a primeira coleta ou execute npm run collect.');
  const previous = await getPreviousSnapshot(latest.id);
  // Se a fonte ficou parada, compara com a última coleta em que houve mudança real.
  const baseline = (await getPreviousComparableSnapshot(latest)) ?? previous;
  const thresholds = await getThresholds();

  let historyResponse = await getSeries({ range: '24h', toId: latest.id, maxPoints: 240 });
  if (historyResponse.points.length < 2) historyResponse = await getSeries({ range: 'all', toId: latest.id, maxPoints: 240 });

  const currentMun = await getRegionRows(latest.id, 'municipality');
  const prevMun = baseline ? await getRegionRows(baseline.id, 'municipality') : null;
  const currentNei = await getRegionRows(latest.id, 'neighborhood');
  const prevNei = baseline ? await getRegionRows(baseline.id, 'neighborhood') : null;
  const municipalities = withComparison(currentMun, prevMun, thresholds);
  const neighborhoods = withComparison(currentNei, prevNei, thresholds);
  const topNeighborhoods = [...neighborhoods]
    .sort((a, b) => b.affected - a.affected || b.occurrences - a.occurrences)
    .slice(0, 8);

  const topOccurrences = await getOccurrencesForSnapshot(latest.id, 8);

  const recentEvents = (await dbQuery<Row>('SELECT * FROM events ORDER BY id DESC LIMIT 8')).map(mapEvent);

  const situationRows = await dbQuery<Row>('SELECT situation, COUNT(*) AS count, COALESCE(SUM(affected), 0) AS affected FROM occurrences WHERE snapshot_id = ? GROUP BY situation ORDER BY count DESC', [latest.id]);
  const situationBreakdown = situationRows.map((row) => ({
    situation: situationLabel(row.situation),
    situationKey: situationKey(row.situation),
    count: Number(row.count),
    affected: Number(row.affected),
  }));

  const agingRows = await dbQuery<Row>(`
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
      ) AS aging_base GROUP BY bucket
    `, [latest.id]);
  const bucketOrder = ['Até 1h', '1h a 6h', '6h a 24h', '24h a 72h', 'Mais de 72h', 'Sem duração'];
  const aging = agingRows
    .map((row) => ({ bucket: String(row.bucket), count: Number(row.count), affected: Number(row.affected) }))
    .sort((a, b) => bucketOrder.indexOf(a.bucket) - bucketOrder.indexOf(b.bucket));

  return {
    snapshot: latest,
    previous,
    baselineForDelta: baseline,
    history: historyResponse.points,
    municipalities,
    topNeighborhoods,
    topOccurrences,
    recentEvents,
    situationBreakdown,
    aging,
    coverage: await getGeoStats(),
    collector: getCollectorState(),
    thresholds,
  };
}

export interface RegionOptions {
  snapshotId?: number | null;
  compareId?: number | null;
  compareMode?: 'previous' | 'first' | 'none';
}

async function resolveCompare(current: Snapshot, options: RegionOptions): Promise<Snapshot | null> {
  if (options.compareMode === 'none') return null;
  if (options.compareId) {
    const snap = await getSnapshot(options.compareId);
    if (!snap) throw new ApiError(404, 'Snapshot de comparação não encontrado');
    return snap;
  }
  if (options.compareMode === 'first') return getFirstSnapshot();
  return (await getPreviousComparableSnapshot(current)) ?? getPreviousSnapshot(current.id);
}

export async function getRegions(level: 'municipality' | 'neighborhood', options: RegionOptions = {}): Promise<RegionsResponse> {
  const current = options.snapshotId ? await getSnapshot(options.snapshotId) : await getLatestSnapshot();
  if (!current) throw new ApiError(404, 'Ainda não há coletas.');
  const compare = await resolveCompare(current, options);
  const thresholds = await getThresholds();
  const currentRows = await getRegionRows(current.id, level);
  const compareRows = compare ? await getRegionRows(compare.id, level) : null;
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

export async function getRegionDetail(level: 'municipality' | 'neighborhood', key: string, options: RegionOptions = {}): Promise<import('../shared/types').RegionDetailResponse> {
  const current = options.snapshotId ? await getSnapshot(options.snapshotId) : await getLatestSnapshot();
  if (!current) throw new ApiError(404, 'Ainda não há coletas.');
  const compare = await resolveCompare(current, options);
  const thresholds = await getThresholds();
  const currentRows = await getRegionRows(current.id, level);
  const target = currentRows.find((r) => r.key === key);
  if (!target) throw new ApiError(404, 'Região não encontrada nesta coleta');
  const compareRows = compare ? await getRegionRows(compare.id, level) : [];
  const [region] = withComparison([target], compareRows, thresholds);

  const historyRows = level === 'municipality'
    ? await dbQuery<Row>(`
        SELECT m.snapshot_id, s.collected_at AS t, m.affected, m.occurrences, m.teams, m.chi
        FROM municipalities m JOIN snapshots s ON s.id = m.snapshot_id
        WHERE m.municipality_key = ? AND m.snapshot_id <= ? ORDER BY m.snapshot_id ASC
      `, [key, current.id])
    : await dbQuery<Row>(`
        SELECT n.snapshot_id, s.collected_at AS t, n.affected, n.occurrences, n.teams, n.chi
        FROM neighborhoods n JOIN snapshots s ON s.id = n.snapshot_id
        WHERE n.region_key = ? AND n.snapshot_id <= ? ORDER BY n.snapshot_id ASC
      `, [key, current.id]);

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
    occurrences = (await dbQuery<Row>('SELECT * FROM occurrences WHERE snapshot_id = ? AND municipality_key = ? ORDER BY affected DESC, chi DESC LIMIT 50', [current.id, target.municipalityKey])).map(mapOccurrence);
  } else {
    occurrences = (await dbQuery<Row>('SELECT * FROM occurrences WHERE snapshot_id = ? AND municipality_key = ? AND neighborhood_key = ? ORDER BY affected DESC, chi DESC LIMIT 50', [current.id, target.municipalityKey, target.key])).map(mapOccurrence);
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
    clauses.push("(LOWER(number) LIKE LOWER(?) ESCAPE '\\' OR LOWER(municipality) LIKE LOWER(?) ESCAPE '\\' OR LOWER(neighborhood) LIKE LOWER(?) ESCAPE '\\' OR LOWER(teams_json) LIKE LOWER(?) ESCAPE '\\')");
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
  // Ordem do fluxo: preparação → deslocamento → execução → finalizadas.
  situation: {
    col: "CASE UPPER(REPLACE(TRIM(situation), ' ', '_')) WHEN 'EM_PREPARACAO' THEN 1 WHEN 'EM_DESLOCAMENTO' THEN 2 WHEN 'EM_EXECUCAO' THEN 3 WHEN 'CONCLUIDA' THEN 4 WHEN 'NORMALIZADA' THEN 4 WHEN 'ENCERRADA' THEN 4 ELSE 5 END",
    extra: ', affected DESC',
  },
  type: { col: 'type', extra: ', affected DESC' },
};

export async function getOccurrences(query: OccurrenceQuery = {}): Promise<OccurrencesResponse> {
  const snapshot = query.snapshotId ? await getSnapshot(query.snapshotId) : await getLatestSnapshot();
  if (!snapshot) throw new ApiError(404, 'Ainda não há coletas.');
  const page = Math.max(1, Math.round(query.page ?? 1));
  const pageSize = Math.min(5000, Math.max(1, Math.round(query.pageSize ?? 25)));
  const sort = OCCURRENCE_SORTS[query.sort ?? 'affected'] ?? OCCURRENCE_SORTS.affected;
  const dir = query.order === 'asc' ? 'ASC' : 'DESC';
  const { where, params } = buildOccurrenceFilter(query, snapshot.id);

  const totalRow = await dbGet<Row>(`SELECT COUNT(*) AS n FROM occurrences WHERE ${where}`, params);
  const total = Number(totalRow?.n ?? 0);
  const summaryRow = (await dbGet<Row>(`
    SELECT COALESCE(SUM(affected),0) AS affected,
           COALESCE(SUM(CASE WHEN teams_count > 0 THEN 1 ELSE 0 END),0) AS with_teams,
           COALESCE(SUM(CASE WHEN teams_count = 0 THEN 1 ELSE 0 END),0) AS without_teams,
           COALESCE(SUM(teams_count),0) AS teams
    FROM occurrences WHERE ${where}
  `, params)) as Row;

  const rows = await dbQuery<Row>(`
    SELECT * FROM occurrences WHERE ${where}
    ORDER BY ${sort.col} ${dir}${sort.extra} LIMIT ? OFFSET ?
  `, [...params, pageSize, (page - 1) * pageSize]);

  const munFacets = await dbQuery<Row>(`
    SELECT municipality_key AS key, MIN(municipality) AS name, COUNT(*) AS count
    FROM occurrences WHERE snapshot_id = ? GROUP BY municipality_key ORDER BY count DESC, name ASC
  `, [snapshot.id]);
  const neiFacets = await dbQuery<Row>(`
    SELECT neighborhood_key AS key, MIN(municipality_key) AS municipality_key, MIN(municipality) AS municipality,
           MIN(neighborhood) AS name, COUNT(*) AS count
    FROM occurrences WHERE snapshot_id = ? GROUP BY municipality_key, neighborhood_key ORDER BY name ASC
  `, [snapshot.id]);
  const sitFacets = await dbQuery<Row>('SELECT situation, COUNT(*) AS count FROM occurrences WHERE snapshot_id = ? GROUP BY situation ORDER BY count DESC', [snapshot.id]);
  const typeFacets = await dbQuery<Row>('SELECT type, COUNT(*) AS count FROM occurrences WHERE snapshot_id = ? GROUP BY type ORDER BY count DESC', [snapshot.id]);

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

export async function getOccurrenceDetail(number: string, snapshotId?: number | null): Promise<OccurrenceDetailResponse> {
  const requested = snapshotId ? await getSnapshot(snapshotId) : await getLatestSnapshot();
  if (!requested) throw new ApiError(404, 'Ainda não há coletas.');
  const rows = await dbQuery<Row>(`
    SELECT o.*, s.collected_at AS seen_at FROM occurrences o
    JOIN snapshots s ON s.id = o.snapshot_id
    WHERE o.number = ? AND o.snapshot_id <= ? ORDER BY o.snapshot_id ASC
  `, [number, requested.id]);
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
  const events = (await dbQuery<Row>('SELECT * FROM events WHERE occurrence_number = ? ORDER BY id DESC LIMIT 40', [number])).map(mapEvent);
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

export async function getEvents(query: EventQuery = {}): Promise<EventsResponse> {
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
  const total = Number((await dbGet<Row>(`SELECT COUNT(*) AS n FROM events WHERE ${baseWhere}`, params))?.n ?? 0);

  const pageClauses = [...clauses];
  const pageParams = [...params];
  if (query.beforeId) {
    pageClauses.push('id < ?');
    pageParams.push(query.beforeId);
  }
  const pageWhere = pageClauses.length ? pageClauses.join(' AND ') : '1=1';
  const rows = await dbQuery<Row>(`SELECT * FROM events WHERE ${pageWhere} ORDER BY id DESC LIMIT ?`, [...pageParams, limit + 1]);
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(mapEvent);

  const sevRows = await dbQuery<Row>(`SELECT severity, COUNT(*) AS n FROM events WHERE ${baseWhere} GROUP BY severity`, params);
  const counts = { positive: 0, negative: 0, neutral: 0, info: 0 };
  for (const row of sevRows) {
    if (row.severity in counts) counts[row.severity as keyof typeof counts] = Number(row.n);
  }

  const typeRows = await dbQuery<Row>('SELECT type, COUNT(*) AS n FROM events GROUP BY type');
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

export async function getDiff(fromId?: number | null, toId?: number | null): Promise<DiffResponse> {
  const to = toId ? await getSnapshot(toId) : await getLatestSnapshot();
  if (!to) throw new ApiError(404, 'Ainda não há coletas.');
  const from = fromId ? await getSnapshot(fromId) : await getPreviousSnapshot(to.id);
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

  const municipalities = buildRegionDiff('municipality', await getRegionRows(from.id, 'municipality'), await getRegionRows(to.id, 'municipality'));
  const neighborhoods = buildRegionDiff('neighborhood', await getRegionRows(from.id, 'neighborhood'), await getRegionRows(to.id, 'neighborhood'));

  const prevOcc = await getOccurrencesForSnapshot(from.id);
  const curOcc = await getOccurrencesForSnapshot(to.id);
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

  const events = (await dbQuery<Row>('SELECT * FROM events WHERE snapshot_id > ? AND snapshot_id <= ? ORDER BY id DESC LIMIT 150', [from.id, to.id])).map(mapEvent);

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

export async function getSystemInfo(): Promise<SystemResponse> {
  const latest = await getLatestSnapshot();
  const first = await getFirstSnapshot();
  const snapshotFlags = await buildSnapshotOptions();
  const flagBySnapshot = new Map(snapshotFlags.map((snap) => [snap.id, snap]));
  const changeStats = summarizeChangeStats(snapshotFlags);
  const geo = getGeoIndex();
  const thresholds = await getThresholds();
  const runRows = await dbQuery<Row>("SELECT * FROM collection_runs WHERE status != 'running' ORDER BY id DESC LIMIT 15");
  const lastSuccess = await dbGet<Row>("SELECT * FROM collection_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1");
  let meta: { sources?: Array<Record<string, any>> } = {};
  try {
    meta = lastSuccess?.meta ? JSON.parse(String(lastSuccess.meta)) : {};
  } catch {
    meta = {};
  }
  const metaByKey = new Map((meta.sources ?? []).map((s) => [String(s.key), s]));

  const latestMunCount = latest ? Number((await dbGet<Row>('SELECT COUNT(*) AS n FROM municipalities WHERE snapshot_id = ?', [latest.id]))?.n ?? 0) : null;
  const latestNeiCount = latest ? Number((await dbGet<Row>('SELECT COUNT(*) AS n FROM neighborhoods WHERE snapshot_id = ?', [latest.id]))?.n ?? 0) : null;
  const sourceDefs: Array<{ key: string; label: string; path: string; description: string; records: number | null; updatedAt: string | null }> = [
    { key: 'state', label: 'Totalizador do estado', path: LIGHT_PATHS.state, description: 'Visão agregada da concessão no Rio de Janeiro.', records: 1, updatedAt: latest?.stateUpdatedAt ?? null },
    { key: 'municipalities', label: 'Ocorrências por município', path: LIGHT_PATHS.municipalities, description: 'Totais e ocorrências detalhadas por município.', records: latestMunCount, updatedAt: latest?.municipalitiesUpdatedAt ?? null },
    { key: 'neighborhoods', label: 'Ocorrências por bairro', path: LIGHT_PATHS.neighborhoods, description: 'Totais e ocorrências por bairro.', records: latestNeiCount, updatedAt: latest?.neighborhoodsUpdatedAt ?? null },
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

  const database = await getDatabaseInfo();

  const count = async (sql: string, ...params: Array<string | number>): Promise<number> => Number((await dbGet<Row>(sql, params))?.n ?? 0);
  const latestId = latest?.id ?? -1;

  return {
    collector: getCollectorState(),
    latest,
    first,
    counts: {
      snapshots: await count('SELECT COUNT(*) AS n FROM snapshots'),
      occurrenceRows: await count('SELECT COUNT(*) AS n FROM occurrences'),
      events: await count('SELECT COUNT(*) AS n FROM events'),
      positiveEvents: await count("SELECT COUNT(*) AS n FROM events WHERE severity = 'positive'"),
      negativeEvents: await count("SELECT COUNT(*) AS n FROM events WHERE severity = 'negative'"),
      municipalities: await count('SELECT COUNT(*) AS n FROM municipalities WHERE snapshot_id = ?', latestId),
      neighborhoods: await count('SELECT COUNT(*) AS n FROM neighborhoods WHERE snapshot_id = ?', latestId),
      geoPolygons: geo.polygons,
    },
    database,
    sources,
    runs: runRows.map((row) => {
      const snapshotId = row.snapshot_id === null || row.snapshot_id === undefined ? null : Number(row.snapshot_id);
      const flag = snapshotId === null ? undefined : flagBySnapshot.get(snapshotId);
      return {
        id: Number(row.id),
        startedAt: String(row.started_at),
        finishedAt: row.finished_at ?? null,
        status: String(row.status),
        durationMs: Number(row.duration_ms ?? 0),
        snapshotId,
        error: row.error ?? null,
        trigger: String(row.trigger ?? 'auto'),
        changeStatus: flag?.changeStatus ?? null,
        eventCount: flag?.eventCount ?? 0,
      };
    }),
    changeStats,
    coverage: await getGeoStats(),
    thresholds,
    intervalSeconds: getCollectorState().intervalSeconds,
  };
}

/**
 * Classifica cada coleta (em ordem crescente de id):
 * - baseline: primeira coleta;
 * - changed: gerou eventos ou mudou algum indicador principal em relação à anterior;
 * - unchanged: repetiu a coleta anterior.
 */
async function buildSnapshotOptions(): Promise<SnapshotOption[]> {
  const snapshots = (await listSnapshots(100000)).reverse();
  const eventRows = await dbQuery<Row>('SELECT snapshot_id, COUNT(*) AS n FROM events GROUP BY snapshot_id');
  const eventCounts = new Map(eventRows.map((row) => [Number(row.snapshot_id), Number(row.n)]));
  return snapshots.map((snap, index) => {
    const previous = index > 0 ? snapshots[index - 1] : null;
    const eventCount = eventCounts.get(snap.id) ?? 0;
    let changeStatus: SnapshotChangeStatus;
    if (!previous) changeStatus = 'baseline';
    else if (eventCount > 0 || !snapshotsShareSourceData(previous, snap)) changeStatus = 'changed';
    else changeStatus = 'unchanged';
    return {
      id: snap.id,
      collectedAt: snap.collectedAt,
      sourceUpdatedAt: snap.sourceUpdatedAt,
      customersAffected: snap.customersAffected,
      occurrencesCount: snap.occurrencesCount,
      teamsCount: snap.teamsCount,
      chi: snap.chi,
      pctWithPower: snap.pctWithPower,
      durationMs: snap.durationMs,
      changeStatus,
      eventCount,
    };
  });
}

/** Lista enxuta de coletas (mais recentes primeiro), com flag de mudança/igual. */
export async function getSnapshotOptions(limit = 300): Promise<SnapshotOption[]> {
  const all = await buildSnapshotOptions();
  return all.slice(-Math.max(1, Math.min(limit, 100000))).reverse();
}

function summarizeChangeStats(all: SnapshotOption[]): SnapshotChangeStats {
  let baselineCount = 0;
  let changedCount = 0;
  let unchangedCount = 0;
  let lastChanged: SnapshotOption | null = null;
  const changeTimes: number[] = [];
  for (const snap of all) {
    if (snap.changeStatus === 'baseline') {
      baselineCount += 1;
      changeTimes.push(Date.parse(snap.collectedAt));
    } else if (snap.changeStatus === 'changed') {
      changedCount += 1;
      lastChanged = snap;
      changeTimes.push(Date.parse(snap.collectedAt));
    } else {
      unchangedCount += 1;
    }
  }
  let avgChangeIntervalSeconds: number | null = null;
  if (changeTimes.length >= 2) {
    const gaps: number[] = [];
    for (let i = 1; i < changeTimes.length; i += 1) {
      const gap = (changeTimes[i] - changeTimes[i - 1]) / 1000;
      if (Number.isFinite(gap) && gap >= 0) gaps.push(gap);
    }
    if (gaps.length) avgChangeIntervalSeconds = gaps.reduce((sum, value) => sum + value, 0) / gaps.length;
  }
  return {
    baselineCount,
    changedCount,
    unchangedCount,
    avgChangeIntervalSeconds,
    lastChangedSnapshotId: lastChanged?.id ?? null,
    lastChangedAt: lastChanged?.collectedAt ?? null,
  };
}

export async function getSnapshotsPage(limit = 300): Promise<SnapshotsResponse> {
  const all = await buildSnapshotOptions();
  const changeStats = summarizeChangeStats(all);
  const safeLimit = Math.max(1, Math.min(limit, 100000));
  return { items: all.slice(-safeLimit).reverse(), total: all.length, changeStats };
}

// ---------------------------------------------------------------------------
// Equipes: histórico de atuação por snapshots
// ---------------------------------------------------------------------------

function parseTeamsJson(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? '[]'));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

interface CurrentTeamStats {
  occurrences: number;
  inField: number;
  affected: number;
  regions: Set<string>;
}

/** Em deslocamento ou em execução: a equipe está atendendo a ocorrência agora. */
function isInField(situation: string): boolean {
  const key = situationKey(situation);
  return key === 'EM_DESLOCAMENTO' || key === 'EM_EXECUCAO';
}

/** Posição nas listas de equipes: em campo, em preparação, outras ativas e, por último, o histórico. */
function occurrenceRank(active: boolean, situation: string): number {
  if (!active) return 3;
  if (isInField(situation)) return 0;
  return situationKey(situation) === 'EM_PREPARACAO' ? 1 : 2;
}

interface TeamAggregate {
  numbers: Set<string>;
  places: Set<string>;
  municipalities: Set<string>;
  firstSeenAt: string;
  lastSeenAt: string;
  durations: Map<string, number | null>;
}

interface CurrentRowSummary {
  teams: string[];
  municipalityKey: string;
  neighborhoodKey: string;
  situation: string;
  affected: number;
  duration: number | null;
}

interface TeamsCache {
  snapshotId: number;
  aggregates: Map<string, TeamAggregate>;
  currentRows: CurrentRowSummary[];
}

export interface TeamsOverviewOptions {
  municipality?: string;
  neighborhood?: string;
}

// O histórico de equipes só cresce a cada coleta. Depois da primeira leitura completa,
// cada nova coleta processa apenas as linhas novas (algumas centenas), não 115 mil.
let teamsCache: TeamsCache | null = null;

function cloneAggregates(source: Map<string, TeamAggregate>): Map<string, TeamAggregate> {
  const copy = new Map<string, TeamAggregate>();
  for (const [team, agg] of source) {
    copy.set(team, {
      numbers: new Set(agg.numbers),
      places: new Set(agg.places),
      municipalities: new Set(agg.municipalities),
      firstSeenAt: agg.firstSeenAt,
      lastSeenAt: agg.lastSeenAt,
      durations: new Map(agg.durations),
    });
  }
  return copy;
}

export async function getTeamsOverview(options: TeamsOverviewOptions = {}): Promise<TeamsResponse> {
  const snapshot = await getLatestSnapshot();
  if (!snapshot) throw new ApiError(404, 'Ainda não há coletas.');
  const compareSnapshot = (await getPreviousComparableSnapshot(snapshot)) ?? (await getPreviousSnapshot(snapshot.id));

  const previous = teamsCache && teamsCache.snapshotId <= snapshot.id ? teamsCache : null;
  const incremental = Boolean(previous && previous.snapshotId < snapshot.id);
  const snapshots = await listSnapshots(5000);
  const snapshotTime = new Map(snapshots.map((s) => [s.id, s.collectedAt]));
  const rows = incremental
    ? await dbQuery<Row>(`
        SELECT snapshot_id, number, neighborhood_key, municipality_key, affected, duration_hours, teams_json, situation
        FROM occurrences
        WHERE teams_count > 0 AND snapshot_id > ? AND snapshot_id <= ?
        ORDER BY snapshot_id ASC
      `, [previous!.snapshotId, snapshot.id])
    : previous && previous.snapshotId === snapshot.id
      ? []
      : await dbQuery<Row>(`
          SELECT snapshot_id, number, neighborhood_key, municipality_key, affected, duration_hours, teams_json, situation
          FROM occurrences WHERE teams_count > 0 ORDER BY snapshot_id ASC
        `);

  const sameSnapshot = Boolean(previous && previous.snapshotId === snapshot.id);
  const aggregates = previous ? cloneAggregates(previous.aggregates) : new Map<string, TeamAggregate>();
  const currentRows: CurrentRowSummary[] = sameSnapshot && previous ? previous.currentRows : [];

  for (const row of rows) {
    const snapshotId = Number(row.snapshot_id);
    const isCurrent = snapshotId === snapshot.id;
    const at = snapshotTime.get(snapshotId) ?? String(snapshot.collectedAt);
    const number = String(row.number);
    const neighborhoodKey = String(row.neighborhood_key);
    const municipalityKey = String(row.municipality_key);
    const affected = Number(row.affected);
    const duration = row.duration_hours === null || row.duration_hours === undefined ? null : Number(row.duration_hours);
    const teams = parseTeamsJson(row.teams_json);
    if (isCurrent) currentRows.push({ teams, municipalityKey, neighborhoodKey, situation: String(row.situation), affected, duration });

    for (const team of teams) {
      let agg = aggregates.get(team);
      if (!agg) {
        agg = {
          numbers: new Set<string>(),
          places: new Set<string>(),
          municipalities: new Set<string>(),
          firstSeenAt: at,
          lastSeenAt: at,
          durations: new Map<string, number | null>(),
        };
        aggregates.set(team, agg);
      }
      agg.numbers.add(number);
      agg.places.add(neighborhoodKey);
      agg.municipalities.add(municipalityKey);
      if (at < agg.firstSeenAt) agg.firstSeenAt = at;
      if (at > agg.lastSeenAt) agg.lastSeenAt = at;
      // As linhas vêm em ordem crescente de coleta: o último valor é o mais recente da ocorrência.
      agg.durations.set(number, duration);
    }
  }

  teamsCache = { snapshotId: snapshot.id, aggregates, currentRows };

  // Filtros opcionais de município/bairro limitam a atuação atual (a lista devolve as
  // equipes que estão na região agora, com os totais atuais restritos ao recorte).
  const filterMunicipality = options.municipality?.trim() || null;
  const filterNeighborhood = options.neighborhood?.trim() || null;
  const scopedCurrent = currentRows.filter(
    (row) =>
      (!filterMunicipality || row.municipalityKey === filterMunicipality) &&
      (!filterNeighborhood || row.neighborhoodKey === filterNeighborhood),
  );
  const currentByTeam = new Map<string, CurrentTeamStats>();
  let durationSum = 0;
  let durationCount = 0;
  for (const row of scopedCurrent) {
    if (row.duration !== null) {
      durationSum += row.duration;
      durationCount += 1;
    }
    for (const team of row.teams) {
      const current = currentByTeam.get(team) ?? { occurrences: 0, inField: 0, affected: 0, regions: new Set<string>() };
      current.occurrences += 1;
      if (isInField(row.situation)) current.inField += 1;
      current.affected += row.affected;
      current.regions.add(row.neighborhoodKey);
      currentByTeam.set(team, current);
    }
  }

  const scoped = Boolean(filterMunicipality || filterNeighborhood);
  const entries = [...aggregates.entries()].filter(([team]) => !scoped || currentByTeam.has(team));
  const list: TeamSummary[] = entries.map(([team, agg]) => {
    const current = currentByTeam.get(team);
    const durations = [...agg.durations.values()].filter((v): v is number => v !== null);
    return {
      team,
      active: Boolean(current?.occurrences),
      currentOccurrences: current?.occurrences ?? 0,
      fieldOccurrences: current?.inField ?? 0,
      currentAffected: current?.affected ?? 0,
      currentRegions: current?.regions.size ?? 0,
      totalOccurrences: agg.numbers.size,
      placesCount: agg.places.size,
      municipalitiesCount: agg.municipalities.size,
      avgDurationHours: durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
      firstSeenAt: agg.firstSeenAt,
      lastSeenAt: agg.lastSeenAt,
    };
  });

  list.sort(
    (a, b) =>
      Number(b.fieldOccurrences > 0) - Number(a.fieldOccurrences > 0) ||
      Number(b.active) - Number(a.active) ||
      b.currentOccurrences - a.currentOccurrences ||
      b.totalOccurrences - a.totalOccurrences ||
      a.team.localeCompare(b.team),
  );

  return {
    snapshot,
    compareSnapshot,
    teams: list,
    totals: {
      teams: list.length,
      activeTeams: list.filter((t) => t.active).length,
      currentAssignments: list.reduce((sum, t) => sum + t.currentOccurrences, 0),
      occurrencesWithTeams: scopedCurrent.length,
      avgDurationHours: durationCount ? durationSum / durationCount : null,
    },
  };
}

/** Coletas dentro de um período (1h, 6h, 12h, 24h, 7d, 30d ou all) e metadados do histórico. */
async function getActivityWindow(range: string): Promise<{ latest: Snapshot | null; snapshots: Snapshot[]; totalSnapshots: number; historyStartsAt: string | null }> {
  const [latest, first] = await Promise.all([getLatestSnapshot(), getFirstSnapshot()]);
  if (!latest) return { latest: null, snapshots: [], totalSnapshots: 0, historyStartsAt: null };
  const totalRow = await dbGet<Row>('SELECT COUNT(*) AS total FROM snapshots WHERE id <= ?', [latest.id]);
  const totalSnapshots = Number(totalRow?.total ?? 0);
  let snapshots: Snapshot[];
  if (range === 'all') {
    snapshots = (await dbQuery<Row>('SELECT * FROM snapshots WHERE id <= ? ORDER BY id ASC', [latest.id])).map(mapSnapshot);
  } else {
    const span = RANGE_MS[range];
    if (!span) throw new ApiError(400, 'Período inválido');
    const startIso = new Date(Date.parse(latest.collectedAt) - span).toISOString();
    snapshots = (
      await dbQuery<Row>('SELECT * FROM snapshots WHERE collected_at >= ? AND collected_at <= ? AND id <= ? ORDER BY id ASC', [startIso, latest.collectedAt, latest.id])
    ).map(mapSnapshot);
  }
  return { latest, snapshots, totalSnapshots, historyStartsAt: first?.collectedAt ?? null };
}

export interface TeamsActivityOptions {
  range?: string;
  municipality?: string | null;
  neighborhood?: string | null;
}

/**
 * Série geral: para cada coleta do período, quantas equipes distintas apareciam em
 * pelo menos uma ocorrência ativa (e quantos vínculos equipe × ocorrência existiam).
 * Respeita o mesmo recorte de município/bairro usado na lista de equipes.
 */
export async function getTeamsActivity(options: TeamsActivityOptions = {}): Promise<TeamsActivityResponse> {
  const range = options.range ?? '24h';
  const window = await getActivityWindow(range);
  const empty: TeamsActivityResponse = {
    range,
    points: [],
    snapshotsInRange: window.snapshots.length,
    totalSnapshots: window.totalSnapshots,
    historyStartsAt: window.historyStartsAt,
    firstAt: null,
    lastAt: null,
  };
  if (!window.snapshots.length) return empty;

  const first = window.snapshots[0];
  const last = window.snapshots[window.snapshots.length - 1];
  const filterMunicipality = options.municipality?.trim() || null;
  const filterNeighborhood = options.neighborhood?.trim() || null;
  let where = 'teams_count > 0 AND snapshot_id >= ? AND snapshot_id <= ?';
  const params: Array<string | number> = [first.id, last.id];
  if (filterMunicipality) {
    where += ' AND municipality_key = ?';
    params.push(filterMunicipality);
  }
  if (filterNeighborhood) {
    where += ' AND neighborhood_key = ?';
    params.push(filterNeighborhood);
  }
  const rows = await dbQuery<Row>(`SELECT snapshot_id, teams_json FROM occurrences WHERE ${where} ORDER BY snapshot_id ASC`, params);
  const bySnapshot = new Map<number, { teams: Set<string>; assignments: number }>();
  for (const row of rows) {
    const snapshotId = Number(row.snapshot_id);
    const teams = [...new Set(parseTeamsJson(row.teams_json))];
    if (!teams.length) continue;
    let acc = bySnapshot.get(snapshotId);
    if (!acc) {
      acc = { teams: new Set<string>(), assignments: 0 };
      bySnapshot.set(snapshotId, acc);
    }
    acc.assignments += teams.length;
    for (const team of teams) acc.teams.add(team);
  }
  const points: TeamsActivityPoint[] = window.snapshots.map((snap) => {
    const acc = bySnapshot.get(snap.id);
    return {
      snapshotId: snap.id,
      t: snap.collectedAt,
      activeTeams: acc?.teams.size ?? 0,
      assignments: acc?.assignments ?? 0,
    };
  });
  return { ...empty, points, firstAt: first.collectedAt, lastAt: last.collectedAt };
}

/**
 * Série de uma equipe: em quantas ocorrências distintas ela aparecia em cada coleta
 * do período. Coletas em que a equipe não aparecia em nenhuma ocorrência valem zero.
 */
export async function getTeamActivity(teamParam: string, range = '24h'): Promise<TeamActivityResponse> {
  const team = String(teamParam ?? '').trim();
  if (!team || !/^[A-Za-z0-9_-]{1,40}$/.test(team)) throw new ApiError(400, 'Código de equipe inválido.');
  const window = await getActivityWindow(range);
  if (!window.latest) throw new ApiError(404, 'Ainda não há coletas.');
  const empty: TeamActivityResponse = {
    team,
    range,
    points: [],
    snapshotsInRange: window.snapshots.length,
    totalSnapshots: window.totalSnapshots,
    historyStartsAt: window.historyStartsAt,
    firstAt: null,
    lastAt: null,
  };
  if (!window.snapshots.length) return empty;

  const like = `%\"${escapeLike(team)}\"%`;
  const exists = await dbGet<Row>(`SELECT 1 AS ok FROM occurrences WHERE teams_count > 0 AND teams_json LIKE ? ESCAPE '\\' LIMIT 1`, [like]);
  if (!exists) throw new ApiError(404, 'Equipe não encontrada no histórico.');

  const first = window.snapshots[0];
  const last = window.snapshots[window.snapshots.length - 1];
  const rows = await dbQuery<Row>(
    `SELECT o.snapshot_id, o.number, o.affected, o.teams_json
     FROM occurrences o
     WHERE o.teams_count > 0 AND o.teams_json LIKE ? ESCAPE '\\' AND o.snapshot_id >= ? AND o.snapshot_id <= ?
     ORDER BY o.snapshot_id ASC, o.number ASC`,
    [like, first.id, last.id],
  );
  const bySnapshot = new Map<number, { numbers: Set<string>; affected: number }>();
  for (const row of rows) {
    if (!parseTeamsJson(row.teams_json).includes(team)) continue;
    const snapshotId = Number(row.snapshot_id);
    let acc = bySnapshot.get(snapshotId);
    if (!acc) {
      acc = { numbers: new Set<string>(), affected: 0 };
      bySnapshot.set(snapshotId, acc);
    }
    const number = String(row.number);
    if (acc.numbers.has(number)) continue;
    acc.numbers.add(number);
    acc.affected += Number(row.affected);
  }
  const points: TeamActivityPoint[] = window.snapshots.map((snap) => {
    const acc = bySnapshot.get(snap.id);
    return {
      snapshotId: snap.id,
      t: snap.collectedAt,
      occurrences: acc?.numbers.size ?? 0,
      affected: acc?.affected ?? 0,
    };
  });
  return { ...empty, points, firstAt: first.collectedAt, lastAt: last.collectedAt };
}

export async function getTeamDetail(teamParam: string): Promise<TeamDetailResponse> {
  const team = String(teamParam ?? '').trim();
  if (!team || !/^[A-Za-z0-9_-]{1,40}$/.test(team)) throw new ApiError(400, 'Código de equipe inválido.');
  const snapshot = await getLatestSnapshot();
  if (!snapshot) throw new ApiError(404, 'Ainda não há coletas.');

  const snapshots = (await listSnapshots(5000)).reverse();
  const snapshotIndex = new Map(snapshots.map((s, index) => [s.id, index]));
  const like = `%\"${escapeLike(team)}\"%`;
  const rows = await dbQuery<Row>(`
    SELECT o.*, s.collected_at AS seen_at
    FROM occurrences o JOIN snapshots s ON s.id = o.snapshot_id
    WHERE o.teams_count > 0 AND o.teams_json LIKE ? ESCAPE '\\'
    ORDER BY o.snapshot_id ASC, o.number ASC
  `, [like]);
  if (!rows.length) throw new ApiError(404, 'Equipe não encontrada no histórico.');

  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const number = String(row.number);
    const list = grouped.get(number);
    if (list) list.push(row);
    else grouped.set(number, [row]);
  }

  const movements: TeamMovement[] = [];
  const occurrences: TeamOccurrenceHistory[] = [];
  const current: Occurrence[] = [];

  for (const [number, list] of grouped) {
    let entries = 0;
    let previousIndex = -2;
    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      const index = snapshotIndex.get(Number(row.snapshot_id)) ?? -1;
      if (i === 0) {
        entries += 1;
        movements.push({
          type: 'entered',
          at: String(row.seen_at),
          snapshotId: Number(row.snapshot_id),
          occurrenceNumber: number,
          municipality: String(row.municipality),
          neighborhood: String(row.neighborhood),
          affected: Number(row.affected),
          situation: String(row.situation),
        });
      } else if (index !== previousIndex + 1) {
        // Saída intermediária: a equipe estava na coleta anterior, não aparece na seguinte e volta depois.
        const previousRow = list[i - 1];
        const afterPrevious = previousIndex >= 0 ? snapshots[previousIndex + 1] : undefined;
        if (afterPrevious) {
          movements.push({
            type: 'left',
            at: afterPrevious.collectedAt,
            snapshotId: afterPrevious.id,
            occurrenceNumber: number,
            municipality: String(previousRow.municipality),
            neighborhood: String(previousRow.neighborhood),
            affected: Number(previousRow.affected),
            situation: String(previousRow.situation),
          });
        }
        entries += 1;
        movements.push({
          type: 'entered',
          at: String(row.seen_at),
          snapshotId: Number(row.snapshot_id),
          occurrenceNumber: number,
          municipality: String(row.municipality),
          neighborhood: String(row.neighborhood),
          affected: Number(row.affected),
          situation: String(row.situation),
        });
      }
      previousIndex = index;
    }

    const first = list[0];
    const last = list[list.length - 1];
    const lastIndex = snapshotIndex.get(Number(last.snapshot_id)) ?? -1;
    const nextSnapshot = lastIndex >= 0 ? snapshots[lastIndex + 1] : undefined;
    const active = Number(last.snapshot_id) === snapshot.id;
    if (!active && nextSnapshot) {
      movements.push({
        type: 'left',
        at: nextSnapshot.collectedAt,
        snapshotId: nextSnapshot.id,
        occurrenceNumber: number,
        municipality: String(last.municipality),
        neighborhood: String(last.neighborhood),
        affected: Number(last.affected),
        situation: String(last.situation),
      });
    }
    if (active) current.push(mapOccurrence(last));

    occurrences.push({
      number,
      municipality: String(last.municipality),
      municipalityKey: String(last.municipality_key),
      neighborhood: String(last.neighborhood),
      neighborhoodKey: String(last.neighborhood_key),
      type: String(last.type),
      situation: String(last.situation),
      situationKey: situationKey(last.situation),
      affected: Number(last.affected),
      durationHours: last.duration_hours === null || last.duration_hours === undefined ? null : Number(last.duration_hours),
      chi: Number(last.chi),
      teams: parseTeamsJson(last.teams_json),
      firstSeenAt: String(first.seen_at),
      lastSeenAt: String(last.seen_at),
      appearances: list.length,
      active,
      enteredAt: String(first.seen_at),
      leftAt: active ? null : (nextSnapshot?.collectedAt ?? null),
      visits: entries,
    });
  }

  current.sort((a, b) => occurrenceRank(true, a.situation) - occurrenceRank(true, b.situation) || b.affected - a.affected || a.number.localeCompare(b.number));
  occurrences.sort(
    (a, b) =>
      occurrenceRank(a.active, a.situation) - occurrenceRank(b.active, b.situation) ||
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      b.affected - a.affected ||
      a.number.localeCompare(b.number),
  );
  movements.sort((a, b) => b.at.localeCompare(a.at) || b.occurrenceNumber.localeCompare(a.occurrenceNumber) || a.type.localeCompare(b.type));
  const entries = movements.filter((m) => m.type === 'entered').length;
  const exits = movements.length - entries;

  interface PlaceAcc {
    regionKey: string;
    municipalityKey: string;
    municipality: string;
    neighborhood: string;
    occurrences: number;
    currentOccurrences: number;
    fieldOccurrences: number;
    affectedSum: number;
    chiSum: number;
    chiCount: number;
    durationSum: number;
    durationCount: number;
    firstSeenAt: string;
    lastSeenAt: string;
  }
  const placeMap = new Map<string, PlaceAcc>();
  for (const occ of occurrences) {
    let place = placeMap.get(occ.neighborhoodKey);
    if (!place) {
      place = {
        regionKey: occ.neighborhoodKey,
        municipalityKey: occ.municipalityKey,
        municipality: occ.municipality,
        neighborhood: occ.neighborhood,
        occurrences: 0,
        currentOccurrences: 0,
        fieldOccurrences: 0,
        affectedSum: 0,
        chiSum: 0,
        chiCount: 0,
        durationSum: 0,
        durationCount: 0,
        firstSeenAt: occ.firstSeenAt,
        lastSeenAt: occ.lastSeenAt,
      };
      placeMap.set(occ.neighborhoodKey, place);
    }
    place.occurrences += 1;
    if (occ.active) place.currentOccurrences += 1;
    if (occ.active && isInField(occ.situation)) place.fieldOccurrences += 1;
    place.affectedSum += occ.affected;
    place.chiSum += occ.chi;
    place.chiCount += 1;
    if (occ.durationHours !== null) {
      place.durationSum += occ.durationHours;
      place.durationCount += 1;
    }
    if (occ.firstSeenAt < place.firstSeenAt) place.firstSeenAt = occ.firstSeenAt;
    if (occ.lastSeenAt > place.lastSeenAt) place.lastSeenAt = occ.lastSeenAt;
  }
  const places: TeamPlace[] = [...placeMap.values()]
    .map((place) => ({
      regionKey: place.regionKey,
      municipalityKey: place.municipalityKey,
      municipality: place.municipality,
      neighborhood: place.neighborhood,
      occurrences: place.occurrences,
      currentOccurrences: place.currentOccurrences,
      fieldOccurrences: place.fieldOccurrences,
      affectedSum: place.affectedSum,
      avgChi: place.chiCount ? place.chiSum / place.chiCount : 0,
      avgDurationHours: place.durationCount ? place.durationSum / place.durationCount : null,
      firstSeenAt: place.firstSeenAt,
      lastSeenAt: place.lastSeenAt,
    }))
    .sort(
      (a, b) =>
        Number(b.fieldOccurrences > 0) - Number(a.fieldOccurrences > 0) ||
        b.occurrences - a.occurrences ||
        b.currentOccurrences - a.currentOccurrences ||
        b.lastSeenAt.localeCompare(a.lastSeenAt) ||
        a.neighborhood.localeCompare(b.neighborhood),
    );

  const durations = occurrences.map((o) => o.durationHours).filter((v): v is number => v !== null);
  const summary: TeamSummary = {
    team,
    active: current.length > 0,
    currentOccurrences: current.length,
    fieldOccurrences: current.filter((occ) => isInField(occ.situation)).length,
    currentAffected: current.reduce((sum, occ) => sum + occ.affected, 0),
    currentRegions: new Set(current.map((occ) => occ.neighborhoodKey)).size,
    totalOccurrences: occurrences.length,
    placesCount: places.length,
    municipalitiesCount: new Set(occurrences.map((occ) => occ.municipalityKey)).size,
    avgDurationHours: durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
    firstSeenAt: occurrences.reduce((min, occ) => (occ.firstSeenAt < min ? occ.firstSeenAt : min), occurrences[0].firstSeenAt),
    lastSeenAt: occurrences.reduce((max, occ) => (occ.lastSeenAt > max ? occ.lastSeenAt : max), occurrences[0].lastSeenAt),
  };

  return {
    team: summary,
    snapshot,
    current,
    occurrences,
    movements,
    movementCounts: { entries, exits },
    places,
  };
}

export { prettyName };
