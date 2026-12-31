import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_THRESHOLDS } from '../shared/impact';
import type { EventItem, Occurrence } from '../shared/types';

/**
 * Teste de integração da camada analítica: usa um arquivo SQLite temporário,
 * semeado com duas fotografias distintas e uma terceira idêntica à segunda.
 * Nenhum dado do banco de desenvolvimento é tocado.
 */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobra-light-analytics-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'analytics-test.db');

let dbRun: typeof import('../server/db')['dbRun'];
let dbQuery: typeof import('../server/db')['dbQuery'];
let closeDatabase: typeof import('../server/db')['closeDatabase'];
let analytics: typeof import('../server/analytics');
let ApiError: typeof import('../server/errors').ApiError;

const SRC1 = '2026-12-31T16:55:00.000Z';
const T1 = '2026-12-31T17:00:00.000Z';
const T2 = '2026-12-31T17:30:00.000Z';
const T3 = '2026-12-31T17:45:00.000Z';

async function seed() {
  const insSnapshot = `INSERT INTO snapshots (
      id, collected_at, source_updated_at, state_updated_at, municipalities_updated_at, neighborhoods_updated_at,
      customers_affected, customers_total, pct_with_power, occurrences_count, teams_count, chi, duration_hours, status, duration_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  await dbRun(insSnapshot, [1, T1, SRC1, SRC1, SRC1, SRC1, 100, 10_000, 99.0, 4, 5, 100.5, 24, 'Normal', 250]);
  await dbRun(insSnapshot, [2, T2, '2026-12-31T17:25:00.000Z', '2026-12-31T17:25:00.000Z', '2026-12-31T17:25:00.000Z', '2026-12-31T17:25:00.000Z', 60, 10_000, 99.4, 4, 4, 80.25, 20, 'Normal', 300]);
  // A coleta 3 repete os indicadores principais da coleta 2 (fonte sem mudança de estado).
  await dbRun(insSnapshot, [3, T3, '2026-12-31T17:25:00.000Z', '2026-12-31T17:25:00.000Z', '2026-12-31T17:25:00.000Z', '2026-12-31T17:25:00.000Z', 60, 10_000, 99.4, 4, 4, 80.25, 20, 'Normal', 180]);

  const insMun = `INSERT INTO municipalities (
      snapshot_id, municipality_key, municipality, occurrences, affected, clients, pct_with_power, chi, duration_hours, teams, status, source_updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  await dbRun(insMun, [1, 'RIO DE JANEIRO', 'RIO DE JANEIRO', 3, 80, 9000, 99.2, 80, 12, 4, 'Normal', SRC1]);
  await dbRun(insMun, [1, 'NITEROI', 'NITERÓI', 1, 20, 1000, 98.0, 20.5, 12, 1, 'Normal', SRC1]);
  for (const snap of [2, 3]) {
    await dbRun(insMun, [snap, 'RIO DE JANEIRO', 'RIO DE JANEIRO', 4, 60, 9000, 99.33, 80.25, 10, 4, 'Normal', '2026-12-31T17:25:00.000Z']);
    await dbRun(insMun, [snap, 'NITEROI', 'NITERÓI', 0, 0, 1000, 100, 0, 0, 0, 'Normal', '2026-12-31T17:25:00.000Z']);
  }

  const insNei = `INSERT INTO neighborhoods (
      snapshot_id, region_key, geo_key, municipality_key, municipality, neighborhood, occurrences, affected, clients,
      pct_impacted, pct_with_power, chi, duration_hours, teams, status, source_updated_at, matched
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const baseNei: Array<[string, string, string, string, string, number, number, number, number, number, number, number, number, number]> = [
    // key, geoKey, munKey, municipality, neighborhood, occ, affected, clients, pctImpacted, pctPower, chi, duration, teams, matched
    ['RIO DE JANEIRO|COPACABANA', 'RIO DE JANEIRO|COPACABANA', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'COPACABANA', 2, 40, 5000, 0.8, 99.2, 40, 12, 2, 1],
    ['RIO DE JANEIRO|GAVEA', 'RIO DE JANEIRO|GAVEA', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'GAVEA', 1, 20, 3000, 0.6667, 99.2, 20, 12, 1, 1],
    ['RIO DE JANEIRO|TIJUCA', 'RIO DE JANEIRO|TIJUCA', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'TIJUCA', 1, 20, 2000, 1.0, 99.2, 20, 12, 1, 1],
    ['NITEROI|CENTRO', 'NITEROI|CENTRO', 'NITEROI', 'NITERÓI', 'CENTRO', 0, 20, 1000, 2.0, 98.0, 20.5, 12, 1, 1],
  ];
  for (const row of baseNei) {
    await dbRun(insNei, [1, ...row.slice(0, 13), 'Normal', SRC1, row[13]]);
  }
  const targetNei: Array<[string, string, string, string, string, number, number, number, number, number, number, number, number, number]> = [
    ['RIO DE JANEIRO|COPACABANA', 'RIO DE JANEIRO|COPACABANA', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'COPACABANA', 1, 10, 5000, 0.2, 99.4, 10, 10, 1, 1],
    ['RIO DE JANEIRO|GAVEA', 'RIO DE JANEIRO|GAVEA', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'GAVEA', 2, 35, 3000, 1.1667, 99.4, 45, 10, 2, 1],
    ['RIO DE JANEIRO|TIJUCA', 'RIO DE JANEIRO|TIJUCA', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'TIJUCA', 1, 15, 2000, 0.75, 99.4, 25.25, 10, 1, 1],
  ];
  for (const snap of [2, 3]) {
    for (const row of targetNei) await dbRun(insNei, [snap, ...row.slice(0, 13), 'Normal', '2026-12-31T17:25:00.000Z', row[13]]);
  }

  const insOcc = `INSERT INTO occurrences (
      snapshot_id, number, municipality_key, municipality, neighborhood_key, neighborhood, type, situation,
      affected, reported_at, duration_hours, chi, teams_count, teams_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  await dbRun(insOcc, [1, '1001', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|COPACABANA', 'COPACABANA', 'NAO PROGRAMADA', 'EM PREPARACAO', 30, '2026-12-31T16:00:00.000Z', 1.0, 30, 0, '[]', 'Normal']);
  await dbRun(insOcc, [1, '1002', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|GAVEA', 'GAVEA', 'NAO PROGRAMADA', 'EM PREPARACAO', 20, '2026-12-31T16:10:00.000Z', 0.8, 16, 1, '["T2"]', 'Normal']);
  await dbRun(insOcc, [1, '1003', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|TIJUCA', 'TIJUCA', 'NAO PROGRAMADA', 'EM EXECUCAO', 20, '2026-12-31T16:20:00.000Z', 2.0, 40, 1, '["T3"]', 'Normal']);
  await dbRun(insOcc, [1, '1004', 'NITEROI', 'NITERÓI', 'NITEROI|CENTRO', 'CENTRO', 'NAO PROGRAMADA', 'EM PREPARACAO', 20, '2026-12-31T16:30:00.000Z', 0.5, 10, 1, '["T4"]', 'Normal']);

  for (const snap of [2, 3]) {
    await dbRun(insOcc, [snap, '1001', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|COPACABANA', 'COPACABANA', 'NAO PROGRAMADA', 'EM DESLOCAMENTO', 10, '2026-12-31T16:00:00.000Z', 1.5, 15, 1, '["T1"]', 'Normal']);
    await dbRun(insOcc, [snap, '1002', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|GAVEA', 'GAVEA', 'NAO PROGRAMADA', 'EM PREPARACAO', 25, '2026-12-31T16:10:00.000Z', 1.2, 30, 2, '["T2","T5"]', 'Normal']);
    await dbRun(insOcc, [snap, '1003', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|TIJUCA', 'TIJUCA', 'NAO PROGRAMADA', 'EM EXECUCAO', 15, '2026-12-31T16:20:00.000Z', 2.5, 37.5, 1, '["T3"]', 'Normal']);
    await dbRun(insOcc, [snap, '1005', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|GAVEA', 'GAVEA', 'NAO PROGRAMADA', 'EM PREPARACAO', 10, '2026-12-31T16:30:00.000Z', 0.1, 1, 0, '[]', 'Normal']);
  }

  const insEvent = `INSERT INTO events (
      snapshot_id, created_at, type, severity, scope, entity_key, entity_name, occurrence_number, municipality, neighborhood,
      title, description, metric, previous_value, current_value, delta, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  await dbRun(insEvent, [2, T2, 'state_change', 'positive', 'state', 'RJ', 'Rio de Janeiro', null, null, null, 'Menos clientes sem energia no estado', 'Resumo do estado', 'affected', 100, 60, -40, '{"before":{"affected":100},"after":{"affected":60}}']);
  await dbRun(insEvent, [2, T2, 'region_better', 'positive', 'region', 'RIO DE JANEIRO|COPACABANA', 'COPACABANA', null, 'RIO DE JANEIRO', 'COPACABANA', 'Recuperação no bairro Copacabana', 'Clientes sem energia 40 → 10 (−30)', 'affected', 40, 10, -30, '{"level":"neighborhood"}']);
  await dbRun(insEvent, [2, T2, 'occurrence_new', 'negative', 'occurrence', '1005', '1005', '1005', 'RIO DE JANEIRO', 'GAVEA', 'Nova ocorrência #1005', 'Gávea · Rio de Janeiro — 10 clientes afetados', 'affected', 0, 10, 10, null]);
  await dbRun(insEvent, [2, T2, 'occurrence_closed', 'positive', 'occurrence', '1004', '1004', '1004', 'NITEROI', 'CENTRO', 'Ocorrência #1004 saiu da lista ativa', 'Não aparece mais na relação ativa', 'affected', 20, 0, -20, null]);
  await dbRun(insEvent, [2, T2, 'occurrence_new', 'info', 'occurrence', '1099', '1099', '1099', 'RIO DE JANEIRO', 'COPACABANA', 'Nova ocorrência #1099', 'Ocorrência de baixo impacto', 'affected', 0, 1, 1, null]);

  // Em PostgreSQL, insere com ids explícitos e avança as sequences para os próximos inserts.
  if (process.env.DATABASE_URL) {
    for (const table of ['snapshots', 'events']) {
      await dbQuery(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT MAX(id) FROM ${table}))`);
    }
  }
}

beforeAll(async () => {
  const dbModule = await import('../server/db');
  dbRun = dbModule.dbRun;
  dbQuery = dbModule.dbQuery;
  closeDatabase = dbModule.closeDatabase;
  analytics = await import('../server/analytics');
  ApiError = (await import('../server/errors')).ApiError;
  await seed();
});

afterAll(async () => {
  await closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const expectApiError = async (fn: () => unknown, status: number, messagePart?: string) => {
  try {
    await fn();
    throw new Error('Era esperado um ApiError, mas a chamada retornou normalmente.');
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as InstanceType<typeof ApiError>).status).toBe(status);
    if (messagePart) expect((error as Error).message).toContain(messagePart);
  }
};

describe('séries temporais e visão geral', () => {
  it('monta a série por período, por ids e com downsample preservando primeiro e último ponto', async () => {
    const series = await analytics.getSeries({ range: '24h' });
    expect(series.range).toBe('24h');
    expect(series.snapshotsInRange).toBe(3);
    expect(series.points.map((p) => p.snapshotId)).toEqual([1, 2, 3]);
    expect(series.points.map((p) => p.affected)).toEqual([100, 60, 60]);
    expect(series.points.map((p) => p.teams)).toEqual([5, 4, 4]);
    expect(series.points[0].t).toBe(T1);
    expect(series.points[0].pctWithPower).toBe(99);
    expect(series.stats).toEqual({ minAffected: 60, maxAffected: 100, minOccurrences: 4, maxOccurrences: 4, avgIntervalSeconds: 1350 });
    expect(series.first?.id).toBe(1);
    expect(series.last?.id).toBe(3);

    const lastHour = await analytics.getSeries({ range: '1h' });
    expect(lastHour.points.map((p) => p.snapshotId)).toEqual([1, 2, 3]);
    expect(lastHour.stats.avgIntervalSeconds).toBe(1350);

    const between = await analytics.getSeries({ fromId: 1, toId: 2, maxPoints: 2 });
    expect(between.points.map((p) => p.snapshotId)).toEqual([1, 2]);
    expect(between.range).toBe('24h');

    const sampled = await analytics.getSeries({ fromId: 1, toId: 3, maxPoints: 2 });
    expect(sampled.points.map((p) => p.snapshotId)).toEqual([1, 3]);
    expect(sampled.snapshotsInRange).toBe(3);
    await expectApiError(async () => analytics.getSeries({ range: 'ontem' }), 400);
    await expectApiError(async () => analytics.getSeries({ fromId: 3, toId: 1 }), 400, 'anterior ao final');
    await expectApiError(async () => analytics.getSeries({ fromId: 999, toId: 1 }), 404, 'Snapshot inicial');
  });

  it('filtra a série por janela personalizada de data e hora (start/end)', async () => {
    const middle = await analytics.getSeries({ start: '2026-12-31T17:10:00.000Z', end: '2026-12-31T17:40:00.000Z' });
    expect(middle.range).toBe('custom');
    expect(middle.snapshotsInRange).toBe(1);
    expect(middle.points.map((p) => p.snapshotId)).toEqual([2]);
    expect(middle.first?.id).toBe(2);
    expect(middle.last?.id).toBe(2);
    expect(middle.stats.avgIntervalSeconds).toBeNull();

    const inclusive = await analytics.getSeries({ start: T1, end: T2 });
    expect(inclusive.points.map((p) => p.snapshotId)).toEqual([1, 2]);

    const onlyStart = await analytics.getSeries({ start: '2026-12-31T17:30:00.000Z' });
    expect(onlyStart.range).toBe('custom');
    expect(onlyStart.points.map((p) => p.snapshotId)).toEqual([2, 3]);

    const onlyEnd = await analytics.getSeries({ end: '2026-12-31T17:20:00.000Z' });
    expect(onlyEnd.points.map((p) => p.snapshotId)).toEqual([1]);

    const earlierDay = await analytics.getSeries({ start: '2026-12-30T00:00:00.000Z', end: '2026-12-30T23:59:59.000Z' });
    expect(earlierDay.points).toEqual([]);
    expect(earlierDay.snapshotsInRange).toBe(0);
    expect(earlierDay.first).toBeNull();
    expect(earlierDay.last?.id).toBe(3);

    await expectApiError(async () => analytics.getSeries({ start: 'nao-e-data' }), 400, 'Data inicial');
    await expectApiError(async () => analytics.getSeries({ end: '2026-12-31T99:99:00Z' }), 400, 'Data final');
    await expectApiError(async () => analytics.getSeries({ start: T3, end: T1 }), 400, 'anterior');
  });

  it('resume o overview com KPIs, rankings, situações, duração e cobertura', async () => {
    const overview = await analytics.getOverview();
    expect(overview.snapshot.id).toBe(3);
    expect(overview.previous?.id).toBe(2);
    // a coleta 2 repetia a fonte da 1; a base de comparação ignora a repetição
    expect(overview.baselineForDelta?.id).toBe(1);
    expect(overview.history.map((p) => p.snapshotId)).toEqual([1, 2, 3]);
    expect(overview.thresholds).toEqual(DEFAULT_THRESHOLDS);

    // top bairros por clientes sem energia na coleta atual
    expect(overview.topNeighborhoods.map((r) => [r.name, r.affected, r.delta?.affected])).toEqual([
      ['GAVEA', 35, 15],
      ['TIJUCA', 15, -5],
      ['COPACABANA', 10, -30],
    ]);
    expect(overview.topNeighborhoods[0]).toMatchObject({ impact: 'high', level: 'neighborhood', municipality: 'RIO DE JANEIRO', matched: true });
    expect(overview.topNeighborhoods[0].delta).toMatchObject({ affected: 15, occurrences: 1, teams: 1, chi: 25 });

    expect(overview.municipalities.map((m) => [m.key, m.affected, m.occurrences, m.teams, m.impact])).toEqual([
      ['RIO DE JANEIRO', 60, 4, 4, 'high'],
      ['NITEROI', 0, 0, 0, 'normal'],
    ]);
    expect(overview.municipalities[0].compare).toMatchObject({ affected: 80 });
    expect(overview.municipalities[0].delta).toMatchObject({ affected: -20 });

    expect(overview.topOccurrences.map((o) => o.number)).toEqual(['1002', '1003', '1001', '1005']);
    expect(overview.topOccurrences[0].affected).toBe(25);

    const bySituation = new Map(overview.situationBreakdown.map((s) => [s.situationKey, s]));
    expect(overview.situationBreakdown).toHaveLength(3);
    expect(bySituation.get('EM_PREPARACAO')).toMatchObject({ situation: 'Em preparação', count: 2, affected: 35 });
    expect(bySituation.get('EM_DESLOCAMENTO')).toMatchObject({ count: 1, affected: 10 });
    expect(bySituation.get('EM_EXECUCAO')).toMatchObject({ count: 1, affected: 15 });

    expect(overview.aging).toEqual([
      { bucket: 'Até 1h', count: 1, affected: 10 },
      { bucket: '1h a 6h', count: 3, affected: 50 },
    ]);

    expect(overview.recentEvents).toHaveLength(5);
    expect(overview.recentEvents[0].id).toBe(5);

    expect(overview.coverage).toMatchObject({
      apiNeighborhoods: 3,
      matchedNeighborhoods: 3,
      unmatchedNeighborhoods: 0,
      affectedTotal: 60,
      affectedCovered: 60,
      pctAffectedCovered: 100,
      occurrencesTotal: 4,
      occurrencesCovered: 4,
      polygons: 1116,
      unmatched: [],
    });
    expect(overview.collector.enabled).toBe(false);
    expect(overview.collector.lastStatus).toBe('never');
  });
});

describe('regiões', () => {
  it('compara municípios com a coleta anterior e calcula totais', async () => {
    const result = await analytics.getRegions('municipality', { snapshotId: 2 });
    expect(result.snapshot.id).toBe(2);
    expect(result.compareSnapshot?.id).toBe(1);
    expect(result.regions).toHaveLength(2);
    const rio = result.regions.find((r) => r.key === 'RIO DE JANEIRO')!;
    expect(rio.delta).toMatchObject({ affected: -20, occurrences: 1, teams: 0, chi: expect.closeTo(0.25, 4) });
    expect(rio.compare).toMatchObject({ affected: 80, occurrences: 3 });
    expect(rio.impact).toBe('high');
    const niteroi = result.regions.find((r) => r.key === 'NITEROI')!;
    expect(niteroi.affected).toBe(0);
    expect(niteroi.delta?.affected).toBe(-20);
    expect(niteroi.impact).toBe('normal');
    expect(result.totals).toEqual({ regions: 2, affected: 60, occurrences: 4, teams: 4, clients: 10_000, chi: 80.25 });
  });

  it('ignora coletas repetidas na comparação padrão com a coleta anterior', async () => {
    const result = await analytics.getRegions('municipality', { snapshotId: 3 });
    expect(result.snapshot.id).toBe(3);
    expect(result.compareSnapshot?.id).toBe(1);
    const rio = result.regions.find((r) => r.key === 'RIO DE JANEIRO')!;
    expect(rio.delta).toMatchObject({ affected: -20, occurrences: 1 });
    expect(rio.compare?.affected).toBe(80);
  });

  it('permite desligar a comparação e usar a primeira coleta como base', async () => {
    const noCompare = await analytics.getRegions('neighborhood', { snapshotId: 2, compareMode: 'none' });
    expect(noCompare.compareSnapshot).toBeNull();
    expect(noCompare.regions).toHaveLength(3);
    expect(noCompare.regions.every((r) => r.delta === null && r.compare === null)).toBe(true);
    expect(noCompare.totals).toMatchObject({ regions: 3, affected: 60, occurrences: 4, teams: 4, clients: 0, chi: 80.25 });

    const withFirst = await analytics.getRegions('neighborhood', { snapshotId: 3, compareMode: 'first' });
    expect(withFirst.compareSnapshot?.id).toBe(1);
    const gape = withFirst.regions.find((r) => r.key === 'RIO DE JANEIRO|GAVEA')!;
    expect(gape.delta?.affected).toBe(15);
    expect(gape.compare?.affected).toBe(20);

    await expectApiError(async () => analytics.getRegions('municipality', { snapshotId: 2, compareId: 999 }), 404, 'Snapshot de comparação');
  });

  it('retorna detalhe da região com histórico e ocorrências', async () => {
    const detail = await analytics.getRegionDetail('neighborhood', 'RIO DE JANEIRO|COPACABANA', { snapshotId: 2 });
    expect(detail.level).toBe('neighborhood');
    expect(detail.compareSnapshot?.id).toBe(1);
    expect(detail.region).toMatchObject({ key: 'RIO DE JANEIRO|COPACABANA', name: 'COPACABANA', affected: 10, occurrences: 1, teams: 1, impact: 'attention' });
    expect(detail.region.delta?.affected).toBe(-30);
    expect(detail.history).toEqual([
      { snapshotId: 1, t: T1, affected: 40, occurrences: 2, teams: 2, chi: 40 },
      { snapshotId: 2, t: T2, affected: 10, occurrences: 1, teams: 1, chi: 10 },
    ]);
    expect(detail.occurrences.map((o) => o.number)).toEqual(['1001']);

    const mun = await analytics.getRegionDetail('municipality', 'RIO DE JANEIRO', { snapshotId: 2 });
    expect(mun.region.affected).toBe(60);
    expect(mun.region.delta?.affected).toBe(-20);
    expect(mun.history.map((h) => h.affected)).toEqual([80, 60]);
    expect(mun.occurrences.map((o) => o.number).sort()).toEqual(['1001', '1002', '1003', '1005']);

    const historical = await analytics.getRegionDetail('neighborhood', 'NITEROI|CENTRO', { snapshotId: 1 });
    expect(historical.region.affected).toBe(20);
    expect(historical.region.delta).toBeNull();
    expect(historical.occurrences.map((o) => o.number)).toEqual(['1004']);

    await expectApiError(async () => analytics.getRegionDetail('neighborhood', 'NITEROI|CENTRO', { snapshotId: 2 }), 404, 'Região não encontrada');
    await expectApiError(async () => analytics.getRegionDetail('municipality', 'INEQUIVOCAL', { snapshotId: 2 }), 404, 'Região não encontrada');
  });
});

describe('comparador (diff entre coletas)', () => {
  it('calcula métricas de estado, regiões e ocorrências entre as coletas 1 e 2', async () => {
    const diff = await analytics.getDiff(1, 2);
    expect(diff.from.id).toBe(1);
    expect(diff.to.id).toBe(2);

    const metric = (key: string) => diff.state.find((m) => m.key === key)!;
    expect(metric('affected')).toMatchObject({ before: 100, after: 60, delta: -40, deltaPct: -40, higherIsBetter: false, tone: 'positive' });
    expect(metric('pctWithPower')).toMatchObject({ before: 99, after: 99.4, higherIsBetter: true, tone: 'positive' });
    expect(metric('occurrences')).toMatchObject({ before: 4, after: 4, delta: 0, deltaPct: 0, tone: 'neutral' });
    expect(metric('teams')).toMatchObject({ before: 5, after: 4, delta: -1, higherIsBetter: true, tone: 'negative' });
    expect(metric('chi')).toMatchObject({ before: 100.5, after: 80.25, delta: -20.25, tone: 'positive' });
    expect(metric('chi').unit).toBe('CHI');
    expect(metric('chi').deltaPct).toBeCloseTo((-20.25 / 100.5) * 100, 6);

    // municípios: ambos melhoraram em clientes sem energia
    const rio = diff.municipalities.find((r) => r.key === 'RIO DE JANEIRO')!;
    expect(rio).toMatchObject({ level: 'municipality', name: 'RIO DE JANEIRO', direction: 'improved' });
    expect(rio.before?.affected).toBe(80);
    expect(rio.after?.affected).toBe(60);
    expect(rio.delta).toMatchObject({ affected: -20, occurrences: 1 });
    const niteroi = diff.municipalities.find((r) => r.key === 'NITEROI')!;
    expect(niteroi.direction).toBe('improved');
    expect(niteroi.delta?.affected).toBe(-20);

    // bairros: ordenados pela magnitude da variação de clientes; quem saiu da coleta vem por último
    expect(diff.neighborhoods.map((r) => [r.key, r.direction])).toEqual([
      ['RIO DE JANEIRO|COPACABANA', 'improved'],
      ['RIO DE JANEIRO|GAVEA', 'worsened'],
      ['RIO DE JANEIRO|TIJUCA', 'improved'],
      ['NITEROI|CENTRO', 'gone'],
    ]);
    const copa = diff.neighborhoods.find((r) => r.key === 'RIO DE JANEIRO|COPACABANA')!;
    expect(copa.delta).toMatchObject({ affected: -30, occurrences: -1, teams: -1, chi: -30 });
    const gavea = diff.neighborhoods.find((r) => r.key === 'RIO DE JANEIRO|GAVEA')!;
    expect(gavea.delta).toMatchObject({ affected: 15, occurrences: 1, teams: 1 });
    const gone = diff.neighborhoods.find((r) => r.key === 'NITEROI|CENTRO')!;
    expect(gone.after).toBeNull();
    expect(gone.delta).toBeNull();
    expect(gone.before?.affected).toBe(20);

    expect(diff.occurrences.counts).toEqual({ new: 1, closed: 1, changed: 3, unchanged: 0 });
    expect(diff.occurrences.new.map((o) => o.number)).toEqual(['1005']);
    expect(diff.occurrences.new[0]).toMatchObject({ municipality: 'RIO DE JANEIRO', neighborhood: 'GAVEA', affected: 10, situationKey: 'EM_PREPARACAO' });
    expect(diff.occurrences.closed.map((o) => o.number)).toEqual(['1004']);
    expect(diff.occurrences.closed[0]).toMatchObject({ municipality: 'NITERÓI', affected: 20, teams: ['T4'] });

    // alteradas: mistas (piora + melhora) primeiro, depois melhoras por magnitude
    expect(diff.occurrences.changed.map((c) => [c.number, c.tone])).toEqual([
      ['1002', 'mixed'],
      ['1001', 'positive'],
      ['1003', 'positive'],
    ]);
    const a = diff.occurrences.changed.find((c) => c.number === '1001')!;
    expect(a.changes.map((c) => c.field)).toEqual(['situation', 'affected', 'teams']);
    expect(a.changes.find((c) => c.field === 'situation')).toMatchObject({ from: 'Em preparação', to: 'Em deslocamento', tone: 'positive', delta: null });
    expect(a.changes.find((c) => c.field === 'affected')).toMatchObject({ from: 30, to: 10, delta: -20, tone: 'positive' });
    expect(a.changes.find((c) => c.field === 'teams')).toMatchObject({ from: 'Sem equipe', to: '1 (T1)', delta: 1, tone: 'positive' });
    const b = diff.occurrences.changed.find((c) => c.number === '1002')!;
    expect(b.changes.find((c) => c.field === 'affected')).toMatchObject({ from: 20, to: 25, delta: 5, tone: 'negative' });
    expect(b.changes.find((c) => c.field === 'teams')).toMatchObject({ from: '1 (T2)', to: '2 (T2, T5)', delta: 1, tone: 'positive' });
    const c = diff.occurrences.changed.find((c) => c.number === '1003')!;
    expect(c.changes).toEqual([{ field: 'affected', label: 'Clientes afetados', from: 20, to: 15, delta: -5, tone: 'positive' }]);

    expect(diff.events).toHaveLength(5);
    expect(diff.events[0].id).toBe(5);
  });

  it('usa a coleta anterior como base padrão e retorna diff vazio quando as coletas são idênticas', async () => {
    const byDefault = await analytics.getDiff();
    expect(byDefault.from.id).toBe(2);
    expect(byDefault.to.id).toBe(3);
    expect(byDefault.state.every((m) => m.delta === 0 && m.tone === 'neutral' && m.deltaPct === 0)).toBe(true);
    expect(byDefault.occurrences.counts).toEqual({ new: 0, closed: 0, changed: 0, unchanged: 4 });
    expect(byDefault.neighborhoods.every((r) => r.direction === 'stable' && r.delta?.affected === 0)).toBe(true);
    expect(byDefault.municipalities.every((r) => r.direction === 'stable')).toBe(true);
    expect(byDefault.events).toEqual([]);
  });

  it('rejeita intervalos inválidos', async () => {
    await expectApiError(async () => analytics.getDiff(2, 1), 400, 'anterior à coleta final');
    await expectApiError(async () => analytics.getDiff(1, 1), 400, 'duas coletas diferentes');
  });
});

describe('ocorrências', () => {
  const numbers = (items: Occurrence[]) => items.map((o) => o.number);

  it('lista, ordena e pagina as ocorrências da coleta', async () => {
    const result = await analytics.getOccurrences({ snapshotId: 2 });
    expect(result.snapshotId).toBe(2);
    expect(result.total).toBe(4);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(25);
    expect(numbers(result.items)).toEqual(['1002', '1003', '1001', '1005']);
    expect(result.items[2]).toMatchObject({ affected: 10, chi: 15, situationKey: 'EM_DESLOCAMENTO', teams: ['T1'], teamsCount: 1 });
    expect(result.summary).toEqual({ affected: 60, withTeams: 3, withoutTeams: 1, teams: 4 });
    expect(result.facets.municipalities).toEqual([{ key: 'RIO DE JANEIRO', name: 'RIO DE JANEIRO', count: 4 }]);
    expect(result.facets.neighborhoods.map((n) => [n.name, n.count]).sort()).toEqual([
      ['COPACABANA', 1],
      ['GAVEA', 2],
      ['TIJUCA', 1],
    ]);
    expect(result.facets.neighborhoods.every((n) => n.municipalityKey === 'RIO DE JANEIRO')).toBe(true);
    const situations = Object.fromEntries(result.facets.situations.map((s) => [s.key, s.count]));
    expect(situations).toEqual({ EM_PREPARACAO: 2, EM_DESLOCAMENTO: 1, EM_EXECUCAO: 1 });
    expect(result.facets.types).toEqual([{ key: 'NAO_PROGRAMADA', count: 4 }]);

    const page2 = await analytics.getOccurrences({ snapshotId: 2, page: 2, pageSize: 2 });
    expect(numbers(page2.items)).toEqual(['1001', '1005']);
    expect(page2.total).toBe(4);
    expect(page2.page).toBe(2);
    expect(page2.summary.affected).toBe(60);

    // em empate de clientes, o CHI maior vem primeiro (desempate fixo por CHI decrescente)
    const asc = await analytics.getOccurrences({ snapshotId: 2, sort: 'affected', order: 'asc', pageSize: 2 });
    expect(numbers(asc.items)).toEqual(['1001', '1005']);

    const byDuration = await analytics.getOccurrences({ snapshotId: 2, sort: 'duration' });
    expect(numbers(byDuration.items)).toEqual(['1003', '1001', '1002', '1005']);
    const byReported = await analytics.getOccurrences({ snapshotId: 2, sort: 'reported', order: 'desc' });
    expect(numbers(byReported.items)).toEqual(['1005', '1003', '1002', '1001']);
  });

  it('ordena por situação (ordem do fluxo) e por tipo', async () => {
    const bySituation = await analytics.getOccurrences({ snapshotId: 2, sort: 'situation', order: 'asc' });
    expect(numbers(bySituation.items)).toEqual(['1002', '1005', '1001', '1003']);
    const bySituationDesc = await analytics.getOccurrences({ snapshotId: 2, sort: 'situation', order: 'desc' });
    expect(numbers(bySituationDesc.items)).toEqual(['1003', '1001', '1002', '1005']);

    // Insere uma ocorrência programada temporária para comprovar a ordem alfabética do tipo.
    await dbRun(`INSERT INTO occurrences (
        snapshot_id, number, municipality_key, municipality, neighborhood_key, neighborhood, type, situation,
        affected, reported_at, duration_hours, chi, teams_count, teams_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [3, '1098', 'RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|GAVEA', 'GAVEA', 'PROGRAMADA', 'EM PREPARACAO', 1, '2026-12-31T16:40:00.000Z', 0.2, 1, 0, '[]', 'Normal']);
    try {
      const typeAsc = await analytics.getOccurrences({ snapshotId: 3, sort: 'type', order: 'asc' });
      expect(numbers(typeAsc.items)).toEqual(['1002', '1003', '1001', '1005', '1098']);
      const typeDesc = await analytics.getOccurrences({ snapshotId: 3, sort: 'type', order: 'desc' });
      expect(numbers(typeDesc.items)).toEqual(['1098', '1002', '1003', '1001', '1005']);
    } finally {
      await dbRun("DELETE FROM occurrences WHERE snapshot_id = 3 AND number = '1098'");
    }
  });

  it('filtra por município, bairro, situação, tipo, equipe, impacto mínimo e busca textual', async () => {
    expect((await analytics.getOccurrences({ snapshotId: 2, municipality: 'RIO DE JANEIRO' })).total).toBe(4);
    expect((await analytics.getOccurrences({ snapshotId: 2, municipality: 'NITEROI' })).total).toBe(0);
    expect(numbers((await analytics.getOccurrences({ snapshotId: 2, neighborhood: 'RIO DE JANEIRO|GAVEA' })).items)).toEqual(['1002', '1005']);

    const preparing = await analytics.getOccurrences({ snapshotId: 2, situation: 'EM PREPARACAO' });
    expect(preparing.total).toBe(2);
    expect(numbers(preparing.items)).toEqual(['1002', '1005']);
    expect((await analytics.getOccurrences({ snapshotId: 2, type: 'NAO PROGRAMADA' })).total).toBe(4);
    expect((await analytics.getOccurrences({ snapshotId: 2, type: 'PROGRAMADA' })).total).toBe(0);

    expect(numbers((await analytics.getOccurrences({ snapshotId: 2, team: 'with' })).items)).toEqual(['1002', '1003', '1001']);
    expect(numbers((await analytics.getOccurrences({ snapshotId: 2, team: 'without' })).items)).toEqual(['1005']);

    const big = await analytics.getOccurrences({ snapshotId: 2, minAffected: 15 });
    expect(numbers(big.items)).toEqual(['1002', '1003']);
    expect(big.summary.affected).toBe(40);

    expect(numbers((await analytics.getOccurrences({ snapshotId: 2, q: 'copa' })).items)).toEqual(['1001']);
    expect(numbers((await analytics.getOccurrences({ snapshotId: 2, q: 'T3' })).items)).toEqual(['1003']);
    expect(numbers((await analytics.getOccurrences({ snapshotId: 2, q: '1005' })).items)).toEqual(['1005']);
    // curinga do LIKE precisa ser escapado
    expect((await analytics.getOccurrences({ snapshotId: 2, q: '%' })).total).toBe(0);
    expect((await analytics.getOccurrences({ snapshotId: 2, q: '_' })).total).toBe(0);

    const combined = await analytics.getOccurrences({ snapshotId: 2, municipality: 'RIO DE JANEIRO', neighborhood: 'RIO DE JANEIRO|GAVEA', team: 'with', q: '1002' });
    expect(numbers(combined.items)).toEqual(['1002']);
  });

  it('retorna o detalhe da ocorrência com histórico entre coletas', async () => {
    const detail = await analytics.getOccurrenceDetail('1001', 2);
    expect(detail.active).toBe(true);
    expect(detail.appearances).toBe(2);
    expect(detail.firstSeenAt).toBe(T1);
    expect(detail.lastSeenAt).toBe(T2);
    expect(detail.occurrence).toMatchObject({ number: '1001', affected: 10, situation: 'EM DESLOCAMENTO', situationKey: 'EM_DESLOCAMENTO', teams: ['T1'], teamsCount: 1, firstSeenAt: T1, lastSeenAt: T2 });
    expect(detail.history.map((h) => [h.snapshotId, h.affected, h.situation, h.teams])).toEqual([
      [1, 30, 'EM PREPARACAO', []],
      [2, 10, 'EM DESLOCAMENTO', ['T1']],
    ]);
    expect(detail.events).toEqual([]);

    // ocorrência encerrada: não está ativa na coleta atual, mas o último registro conhecido é exibido
    const closed = await analytics.getOccurrenceDetail('1004', 2);
    expect(closed.active).toBe(false);
    expect(closed.appearances).toBe(1);
    expect(closed.firstSeenAt).toBe(T1);
    expect(closed.lastSeenAt).toBe(T1);
    expect(closed.occurrence).toMatchObject({ number: '1004', municipality: 'NITERÓI', affected: 20, firstSeenAt: T1, lastSeenAt: T1 });
    expect(closed.history).toHaveLength(1);
    expect(closed.events.map((e) => e.type)).toEqual(['occurrence_closed']);

    await expectApiError(async () => analytics.getOccurrenceDetail('9999'), 404, 'Ocorrência não encontrada');
  });
});

describe('eventos e linha do tempo', () => {
  it('pagina por cursor, filtra por categoria/severidade e calcula contagens', async () => {
    const all = await analytics.getEvents();
    expect(all.total).toBe(5);
    expect(all.items.map((e) => e.id)).toEqual([5, 4, 3, 2, 1]);
    expect(all.hasMore).toBe(false);
    expect(all.nextBefore).toBeNull();
    expect(all.items[0]).toMatchObject({ type: 'occurrence_new', severity: 'info', scope: 'occurrence', title: 'Nova ocorrência #1099' });
    expect(all.items[1]).toMatchObject({ type: 'occurrence_closed', severity: 'positive', occurrenceNumber: '1004' });
    expect(all.items[3].metadata).toEqual({ level: 'neighborhood' });
    expect(all.counts).toEqual({ positive: 3, negative: 1, neutral: 0, info: 1 });
    expect(all.categories).toEqual({ all: 5, new: 2, closed: 1, status: 0, affected: 0, teams: 0, region: 1, state: 1 });

    const firstPage = await analytics.getEvents({ limit: 2 });
    expect(firstPage.items.map((e) => e.id)).toEqual([5, 4]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextBefore).toBe(4);
    expect(firstPage.total).toBe(5);

    const secondPage = await analytics.getEvents({ limit: 2, beforeId: 4 });
    expect(secondPage.items.map((e) => e.id)).toEqual([3, 2]);
    expect(secondPage.hasMore).toBe(true);
    expect(secondPage.nextBefore).toBe(2);

    const thirdPage = await analytics.getEvents({ limit: 2, beforeId: 2 });
    expect(thirdPage.items.map((e) => e.id)).toEqual([1]);
    expect(thirdPage.hasMore).toBe(false);
    expect(thirdPage.nextBefore).toBeNull();

    const newEvents = await analytics.getEvents({ category: 'new' });
    expect(newEvents.total).toBe(2);
    expect(newEvents.items.map((e) => e.id)).toEqual([5, 3]);
    expect(newEvents.items.every((e) => e.type === 'occurrence_new')).toBe(true);
    expect(newEvents.counts).toEqual({ positive: 0, negative: 1, neutral: 0, info: 1 });

    const region = await analytics.getEvents({ category: 'region' });
    expect(region.total).toBe(1);
    expect(region.items[0]).toMatchObject({ type: 'region_better', entityKey: 'RIO DE JANEIRO|COPACABANA', metadata: { level: 'neighborhood' } });

    const positive = await analytics.getEvents({ severity: 'positive' });
    expect(positive.items.map((e) => e.id)).toEqual([4, 2, 1]);
    expect(positive.counts).toEqual({ positive: 3, negative: 0, neutral: 0, info: 0 });

    const stateAndPositive = await analytics.getEvents({ category: 'state', severity: 'positive' });
    expect(stateAndPositive.total).toBe(1);
    expect(stateAndPositive.items[0].type).toBe('state_change');

    // categoria desconhecida cai para "tudo"; limite é normalizado
    expect((await analytics.getEvents({ category: 'inexistente' })).total).toBe(5);
    const limited = await analytics.getEvents({ limit: 0 });
    expect(limited.items).toHaveLength(1);
    expect(limited.hasMore).toBe(true);
  });
});

describe('sistema e opções de coleta', () => {
  it('consolida contagens, cobertura, fontes e banco', async () => {
    const info = await analytics.getSystemInfo();
    expect(info.latest?.id).toBe(3);
    expect(info.first?.id).toBe(1);
    expect(info.counts).toEqual({
      snapshots: 3,
      occurrenceRows: 12,
      events: 5,
      positiveEvents: 3,
      negativeEvents: 1,
      municipalities: 2,
      neighborhoods: 3,
      geoPolygons: 1116,
    });
    if (process.env.DATABASE_URL) expect(info.database.path).toMatch(/^PostgreSQL/);
    else expect(info.database.path).toBe(process.env.DATABASE_PATH);
    expect(info.database.sizeBytes).toBeGreaterThan(0);
    expect(info.sources.map((s) => s.key)).toEqual(['state', 'municipalities', 'neighborhoods', 'geo']);
    expect(info.sources.find((s) => s.key === 'geo')).toMatchObject({ ok: true, records: 1116 });
    expect(info.coverage).toMatchObject({ apiNeighborhoods: 3, matchedNeighborhoods: 3, unmatchedNeighborhoods: 0, pctAffectedCovered: 100, polygons: 1116 });
    expect(info.runs).toEqual([]);
    expect(info.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(info.intervalSeconds).toBeGreaterThanOrEqual(15);
  });

  it('marca cada execução do coletor com o resultado da coleta', async () => {
    await dbRun(
      'INSERT INTO collection_runs (started_at, finished_at, status, duration_ms, snapshot_id, error, trigger, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [T1, T2, 'success', 321, 2, null, 'auto', '{}'],
    );
    const info = await analytics.getSystemInfo();
    expect(info.runs).toHaveLength(1);
    expect(info.runs[0]).toMatchObject({ snapshotId: 2, status: 'success', durationMs: 321, trigger: 'auto', changeStatus: 'changed', eventCount: 5 });
    expect(info.changeStats).toEqual({
      baselineCount: 1,
      changedCount: 1,
      unchangedCount: 1,
      avgChangeIntervalSeconds: 1800,
      lastChangedSnapshotId: 2,
      lastChangedAt: T2,
    });
  });

  it('lista opções de snapshot em ordem decrescente com flag de mudança', async () => {
    const options = await analytics.getSnapshotOptions(10);
    expect(options.map((o) => o.id)).toEqual([3, 2, 1]);
    expect(options[1]).toMatchObject({ id: 2, customersAffected: 60, occurrencesCount: 4, teamsCount: 4, chi: 80.25, pctWithPower: 99.4, durationMs: 300 });
    expect(options.map((o) => [o.id, o.changeStatus, o.eventCount])).toEqual([
      [3, 'unchanged', 0],
      [2, 'changed', 5],
      [1, 'baseline', 0],
    ]);
  });

  it('resume quantas coletas mudaram, ficaram iguais e o tempo médio entre mudanças', async () => {
    const page = await analytics.getSnapshotsPage(10);
    expect(page.total).toBe(3);
    expect(page.items.map((s) => [s.id, s.changeStatus])).toEqual([[3, 'unchanged'], [2, 'changed'], [1, 'baseline']]);
    expect(page.changeStats).toEqual({
      baselineCount: 1,
      changedCount: 1,
      unchangedCount: 1,
      avgChangeIntervalSeconds: 1800,
      lastChangedSnapshotId: 2,
      lastChangedAt: T2,
    });

    const onlyTwo = await analytics.getSnapshotsPage(2);
    expect(onlyTwo.items.map((s) => s.id)).toEqual([3, 2]);
    expect(onlyTwo.total).toBe(3);
    expect(onlyTwo.changeStats).toEqual(page.changeStats);
  });
});

describe('equipes: histórico, entradas, saídas, lugares e tempo médio', () => {
  it('lista todas as equipes com totais atuais e históricos', async () => {
    const result = await analytics.getTeamsOverview();
    expect(result.snapshot.id).toBe(3);
    expect(result.compareSnapshot?.id).toBe(1);
    // T1 e T3 estão em deslocamento/execução: sempre antes de quem só está em preparação ou fora da lista.
    expect(result.teams.map((t) => t.team)).toEqual(['T1', 'T3', 'T2', 'T5', 'T4']);
    expect(result.totals.teams).toBe(5);
    expect(result.totals.activeTeams).toBe(4);
    expect(result.totals.currentAssignments).toBe(4);
    expect(result.totals.occurrencesWithTeams).toBe(3);
    expect(result.totals.avgDurationHours).toBeCloseTo(5.2 / 3, 5);

    const t2 = result.teams.find((t) => t.team === 'T2')!;
    expect(t2).toMatchObject({
      active: true,
      currentOccurrences: 1,
      currentAffected: 25,
      currentRegions: 1,
      totalOccurrences: 1,
      placesCount: 1,
      municipalitiesCount: 1,
      avgDurationHours: 1.2,
      firstSeenAt: T1,
      lastSeenAt: T3,
    });
    const t4 = result.teams.find((t) => t.team === 'T4')!;
    expect(t4).toMatchObject({ active: false, currentOccurrences: 0, currentAffected: 0, currentRegions: 0, totalOccurrences: 1, avgDurationHours: 0.5, firstSeenAt: T1, lastSeenAt: T1 });
    expect(result.teams.find((t) => t.team === 'T5')).toMatchObject({ active: true, currentOccurrences: 1, totalOccurrences: 1, firstSeenAt: T2, lastSeenAt: T3, avgDurationHours: 1.2 });
  });

  it('mostra histórico da equipe, lugares e movimentos de entrada e saída', async () => {
    const t2 = await analytics.getTeamDetail('T2');
    expect(t2.team).toMatchObject({ team: 'T2', active: true, currentOccurrences: 1, totalOccurrences: 1, avgDurationHours: 1.2 });
    expect(t2.current.map((o) => o.number)).toEqual(['1002']);
    expect(t2.occurrences).toHaveLength(1);
    expect(t2.occurrences[0]).toMatchObject({
      number: '1002',
      municipality: 'RIO DE JANEIRO',
      neighborhood: 'GAVEA',
      neighborhoodKey: 'RIO DE JANEIRO|GAVEA',
      affected: 25,
      durationHours: 1.2,
      chi: 30,
      teams: ['T2', 'T5'],
      firstSeenAt: T1,
      lastSeenAt: T3,
      appearances: 3,
      active: true,
      enteredAt: T1,
      leftAt: null,
      visits: 1,
    });
    expect(t2.movementCounts).toEqual({ entries: 1, exits: 0 });
    expect(t2.movements.map((m) => [m.type, m.at, m.occurrenceNumber])).toEqual([['entered', T1, '1002']]);
    expect(t2.places).toHaveLength(1);
    expect(t2.places[0]).toMatchObject({
      regionKey: 'RIO DE JANEIRO|GAVEA',
      municipality: 'RIO DE JANEIRO',
      neighborhood: 'GAVEA',
      occurrences: 1,
      currentOccurrences: 1,
      affectedSum: 25,
      avgChi: 30,
      avgDurationHours: 1.2,
      firstSeenAt: T1,
      lastSeenAt: T3,
    });
  });

  it('registra a saída da equipe quando ela deixa a ocorrência ou a ocorrência sai da lista', async () => {
    const t4 = await analytics.getTeamDetail('T4');
    expect(t4.team).toMatchObject({ team: 'T4', active: false, currentOccurrences: 0, totalOccurrences: 1, firstSeenAt: T1, lastSeenAt: T1 });
    expect(t4.current).toEqual([]);
    expect(t4.occurrences[0]).toMatchObject({ number: '1004', active: false, enteredAt: T1, leftAt: T2, visits: 1, appearances: 1 });
    expect(t4.movementCounts).toEqual({ entries: 1, exits: 1 });
    expect(t4.movements.map((m) => [m.type, m.at, m.occurrenceNumber, m.snapshotId])).toEqual([
      ['left', T2, '1004', 2],
      ['entered', T1, '1004', 1],
    ]);
    expect(t4.places[0]).toMatchObject({ regionKey: 'NITEROI|CENTRO', neighborhood: 'CENTRO', municipality: 'NITERÓI', occurrences: 1, currentOccurrences: 0, affectedSum: 20, avgDurationHours: 0.5 });
  });

  it('equipe que entra depois do início aparece como entrada e ainda ativa', async () => {
    const t1 = await analytics.getTeamDetail('T1');
    expect(t1.occurrences[0]).toMatchObject({ number: '1001', firstSeenAt: T2, lastSeenAt: T3, enteredAt: T2, leftAt: null, active: true, visits: 1 });
    expect(t1.movementCounts).toEqual({ entries: 1, exits: 0 });

    const t5 = await analytics.getTeamDetail('T5');
    expect(t5.current.map((o) => o.number)).toEqual(['1002']);
    expect(t5.movements.map((m) => [m.type, m.at, m.snapshotId])).toEqual([['entered', T2, 2]]);
  });

  it('filtra equipes em atuação atual por bairro e município', async () => {
    const gavea = await analytics.getTeamsOverview({ neighborhood: 'RIO DE JANEIRO|GAVEA' });
    expect(gavea.teams.map((t) => t.team)).toEqual(['T2', 'T5']);
    expect(gavea.totals).toMatchObject({ teams: 2, activeTeams: 2, currentAssignments: 2, occurrencesWithTeams: 1, avgDurationHours: 1.2 });
    expect(gavea.teams[0]).toMatchObject({ team: 'T2', active: true, currentOccurrences: 1, currentAffected: 25, currentRegions: 1, totalOccurrences: 1 });
    expect(gavea.teams[0].currentRegions).toBe(1);

    const rio = await analytics.getTeamsOverview({ municipality: 'RIO DE JANEIRO' });
    expect(rio.teams.map((t) => t.team)).toEqual(['T1', 'T3', 'T2', 'T5']);
    expect(rio.totals).toMatchObject({ teams: 4, activeTeams: 4, currentAssignments: 4, occurrencesWithTeams: 3 });
    expect(rio.teams.find((t) => t.team === 'T4')).toBeUndefined();

    const niteroi = await analytics.getTeamsOverview({ municipality: 'NITEROI' });
    expect(niteroi.teams).toEqual([]);
    expect(niteroi.totals).toMatchObject({ teams: 0, activeTeams: 0, currentAssignments: 0, occurrencesWithTeams: 0, avgDurationHours: null });
  });

  it('valida o código e retorna 404 para equipe inexistente', async () => {
    await expectApiError(async () => analytics.getTeamDetail('T2%'), 400, 'Código de equipe inválido');
    await expectApiError(async () => analytics.getTeamDetail(''), 400, 'Código de equipe inválido');
    await expectApiError(async () => analytics.getTeamDetail('ZZZ999'), 404, 'Equipe não encontrada');
  });
});

// Garante que o tipo importado seja usado também em tempo de compilação.
export type _Event = EventItem;
