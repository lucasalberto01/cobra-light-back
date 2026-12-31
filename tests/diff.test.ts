import { describe, expect, it } from 'vitest';
import type { Occurrence, Snapshot } from '../shared/types';
import { buildEvents, type RegionDiffContext } from '../server/diff';
import type { NormalizedRegion, NormalizedSnapshot } from '../server/transform';

const T0 = '2026-12-31T17:00:00.000Z';
const T1 = '2026-12-31T17:01:00.000Z';

const makeSnapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  id: 1,
  collectedAt: T0,
  sourceUpdatedAt: '2026-12-31T16:55:00.000Z',
  stateUpdatedAt: '2026-12-31T16:55:00.000Z',
  municipalitiesUpdatedAt: '2026-12-31T16:55:00.000Z',
  neighborhoodsUpdatedAt: '2026-12-31T16:55:00.000Z',
  customersAffected: 100,
  customersTotal: 10_000,
  pctWithPower: 99,
  occurrencesCount: 1,
  teamsCount: 1,
  chi: 100,
  durationHours: 24,
  status: 'Normal',
  durationMs: 200,
  ...over,
});

const makeOccurrence = (over: Partial<Occurrence> & { number: string }): Occurrence => ({
  municipality: 'RIO DE JANEIRO',
  municipalityKey: 'RIO DE JANEIRO',
  neighborhood: 'COPACABANA',
  neighborhoodKey: 'RIO DE JANEIRO|COPACABANA',
  type: 'NAO PROGRAMADA',
  situation: 'EM PREPARACAO',
  situationKey: 'EM_PREPARACAO',
  affected: 1,
  reportedAt: '2026-12-31T16:00:00.000Z',
  durationHours: 1,
  chi: 1,
  teamsCount: 0,
  teams: [],
  status: 'Normal',
  ...over,
});

const makeRegion = (
  over: Partial<NormalizedRegion> & { key: string; name: string; affected: number; occurrences: number },
): NormalizedRegion => ({
  municipality: 'RIO DE JANEIRO',
  municipalityKey: 'RIO DE JANEIRO',
  clients: 1000,
  pctWithPower: 99,
  pctImpacted: 1,
  chi: 1,
  durationHours: 1,
  teams: 0,
  status: 'Normal',
  sourceUpdatedAt: null,
  ...over,
});

const makeCurrent = (prev: Snapshot, over: Partial<NormalizedSnapshot> = {}): NormalizedSnapshot => ({
  collectedAt: T1,
  sourceUpdatedAt: '2026-12-31T16:56:00.000Z',
  stateUpdatedAt: '2026-12-31T16:56:00.000Z',
  municipalitiesUpdatedAt: '2026-12-31T16:56:00.000Z',
  neighborhoodsUpdatedAt: '2026-12-31T16:56:00.000Z',
  customersAffected: prev.customersAffected,
  customersTotal: prev.customersTotal,
  pctWithPower: prev.pctWithPower,
  occurrencesCount: prev.occurrencesCount,
  teamsCount: prev.teamsCount,
  chi: prev.chi,
  durationHours: prev.durationHours,
  status: prev.status,
  municipalities: [],
  neighborhoods: [],
  occurrences: [],
  consistency: {
    stateOccurrences: prev.occurrencesCount,
    municipalityOccurrences: 0,
    normalizedOccurrences: 0,
    neighborhoodTotals: 0,
    affectedFromNeighborhoods: 0,
  },
  ...over,
});

const regionContext = (municipalities: Array<{ key: string; name: string; affected: number; occurrences: number }>, neighborhoods: Array<{ key: string; name: string; municipality?: string; affected: number; occurrences: number }> = []): RegionDiffContext => ({
  municipalities: municipalities.map((m) => ({ ...m, municipality: '' })),
  neighborhoods: neighborhoods.map((n) => ({ ...n, municipality: n.municipality ?? 'RIO DE JANEIRO' })),
});

describe('motor de diff e eventos', () => {
  it('não gera eventos na primeira coleta', () => {
    const cur = makeCurrent(makeSnapshot());
    expect(buildEvents(null, cur, [], null)).toEqual([]);
  });

  it('não gera eventos quando nada mudou', () => {
    const prev = makeSnapshot();
    const o = makeOccurrence({ number: '1001', affected: 10, teamsCount: 1, teams: ['T1'] });
    const cur = makeCurrent(prev, { occurrences: [o] });
    expect(buildEvents(prev, cur, [o], regionContext([]))).toEqual([]);
  });

  it('resume a variação do estado com severidade, delta e descrição', () => {
    const prev = makeSnapshot({ customersAffected: 100, pctWithPower: 99, occurrencesCount: 10, teamsCount: 5, chi: 100 });
    const better = makeCurrent(prev, { customersAffected: 80, pctWithPower: 99.2, occurrencesCount: 9, teamsCount: 6, chi: 90 });
    const events = buildEvents(prev, better, [], regionContext([]));
    expect(events).toHaveLength(1);
    const state = events[0];
    expect(state.type).toBe('state_change');
    expect(state.scope).toBe('state');
    expect(state.severity).toBe('positive');
    expect(state.title).toBe('Menos clientes sem energia no estado');
    expect(state.metric).toBe('affected');
    expect(state.previousValue).toBe(100);
    expect(state.currentValue).toBe(80);
    expect(state.delta).toBe(-20);
    expect(state.description).toContain('clientes sem energia 100 → 80 (−20)');
    expect(state.description).toContain('ocorrências 10 → 9 (−1)');
    expect(state.description).toContain('equipes 5 → 6 (+1)');
    expect(state.description).toContain('CHI 100 → 90 (−10)');
    expect(state.metadata).toMatchObject({ before: { affected: 100, occurrences: 10, teams: 5, chi: 100 }, after: { affected: 80, occurrences: 9, teams: 6, chi: 90 } });

    const worse = makeCurrent(prev, { customersAffected: 120 });
    const worseEvent = buildEvents(prev, worse, [], regionContext([]))[0];
    expect(worseEvent.severity).toBe('negative');
    expect(worseEvent.title).toBe('Mais clientes sem energia no estado');
    expect(worseEvent.delta).toBe(20);

    const onlyChi = makeCurrent(prev, { chi: 90.5 });
    const neutral = buildEvents(prev, onlyChi, [], regionContext([]))[0];
    expect(neutral.severity).toBe('neutral');
    expect(neutral.title).toBe('Indicadores do estado atualizados');
    expect(neutral.delta).toBe(0);
    expect(neutral.description).toContain('CHI 100 → 90,5 (−9,5)');
  });

  it('classifica novas ocorrências pelo impacto e ignora ocorrências encerradas quando ainda existem', () => {
    const prev = makeSnapshot({ occurrencesCount: 0 });
    const small = makeOccurrence({ number: '2001', affected: 3, neighborhood: 'GAVEA', neighborhoodKey: 'RIO DE JANEIRO|GAVEA' });
    const big = makeOccurrence({ number: '2002', affected: 30, type: 'PROGRAMADA' });
    const cur = makeCurrent(prev, { occurrencesCount: 2, occurrences: [small, big] });
    const events = buildEvents(prev, cur, [], regionContext([])).filter((e) => e.scope === 'occurrence');
    expect(events).toHaveLength(2);
    const smallEvent = events.find((e) => e.occurrenceNumber === '2001')!;
    expect(smallEvent.type).toBe('occurrence_new');
    expect(smallEvent.severity).toBe('info');
    expect(smallEvent.previousValue).toBe(0);
    expect(smallEvent.currentValue).toBe(3);
    expect(smallEvent.delta).toBe(3);
    expect(smallEvent.title).toBe('Nova ocorrência #2001');
    expect(smallEvent.description).toBe('Gávea · Rio de Janeiro — Em preparação · 3 clientes afetados · não programada');

    const bigEvent = events.find((e) => e.occurrenceNumber === '2002')!;
    expect(bigEvent.severity).toBe('negative');
    expect(bigEvent.title).toBe('Nova ocorrência #2002');
    expect(bigEvent.description).toContain('30 clientes afetados');
    expect(bigEvent.description).toContain('programada');
    expect(events.some((e) => e.type === 'occurrence_closed')).toBe(false);
  });

  it('registra saída da lista ativa como possivelmente encerrada', () => {
    const prev = makeSnapshot();
    const before = makeOccurrence({ number: '3001', affected: 12 });
    const cur = makeCurrent(prev, { occurrences: [] });
    const events = buildEvents(prev, cur, [before], regionContext([]));
    expect(events).toHaveLength(1);
    const closed = events[0];
    expect(closed.type).toBe('occurrence_closed');
    expect(closed.severity).toBe('positive');
    expect(closed.title).toBe('Ocorrência #3001 saiu da lista ativa');
    expect(closed.description).toContain('não aparece mais na relação ativa da Light');
    expect(closed.description).toContain('12 clientes afetados antes');
    expect(closed.previousValue).toBe(12);
    expect(closed.currentValue).toBe(0);
    expect(closed.delta).toBe(-12);
    expect(closed.metadata).toEqual({ lastSituation: 'EM PREPARACAO', durationHours: 1 });
  });

  it('detecta avanço e retrocesso de situação', () => {
    const prev = makeSnapshot();
    const before = makeOccurrence({ number: '4001', situation: 'EM_PREPARACAO', situationKey: 'EM_PREPARACAO' });
    const after = makeOccurrence({ number: '4001', situation: 'EM_DESLOCAMENTO', situationKey: 'EM_DESLOCAMENTO' });
    const forward = buildEvents(prev, makeCurrent(prev, { occurrences: [after] }), [before], regionContext([]));
    expect(forward).toHaveLength(1);
    expect(forward[0].type).toBe('occurrence_status');
    expect(forward[0].severity).toBe('positive');
    expect(forward[0].title).toBe('Ocorrência #4001 avançou para em deslocamento');
    expect(forward[0].description).toContain('Em preparação → Em deslocamento');
    expect(forward[0].metadata).toEqual({ from: 'EM_PREPARACAO', to: 'EM_DESLOCAMENTO', affected: 1 });

    const executing = makeOccurrence({ number: '4001', situation: 'EM_EXECUCAO', situationKey: 'EM_EXECUCAO' });
    const backward = buildEvents(prev, makeCurrent(prev, { occurrences: [before] }), [executing], regionContext([]));
    expect(backward).toHaveLength(1);
    expect(backward[0].type).toBe('occurrence_status');
    expect(backward[0].severity).toBe('neutral');
    expect(backward[0].title).toBe('Situação alterada na ocorrência #4001');
    expect(backward[0].description).toContain('Em execução → Em preparação');
  });

  it('detecta aumento e redução de clientes afetados em uma ocorrência', () => {
    const prev = makeSnapshot();
    const base = makeOccurrence({ number: '5001', affected: 10 });
    const up = makeOccurrence({ number: '5001', affected: 15 });
    const upEvents = buildEvents(prev, makeCurrent(prev, { occurrences: [up] }), [base], regionContext([]));
    expect(upEvents).toHaveLength(1);
    expect(upEvents[0]).toMatchObject({ type: 'occurrence_affected_up', severity: 'negative', metric: 'affected', previousValue: 10, currentValue: 15, delta: 5 });
    expect(upEvents[0].title).toBe('Mais clientes atingidos na ocorrência #5001');
    expect(upEvents[0].description).toContain('10 → 15 clientes (+5)');

    const down = makeOccurrence({ number: '5001', affected: 7 });
    const downEvents = buildEvents(prev, makeCurrent(prev, { occurrences: [down] }), [base], regionContext([]));
    expect(downEvents).toHaveLength(1);
    expect(downEvents[0]).toMatchObject({ type: 'occurrence_affected_down', severity: 'positive', previousValue: 10, currentValue: 7, delta: -3 });
    expect(downEvents[0].title).toBe('Menos clientes atingidos na ocorrência #5001');
    expect(downEvents[0].description).toContain('10 → 7 clientes (−3)');
  });

  it('detecta mudanças de equipes, inclusive realocação sem alterar o total', () => {
    const prev = makeSnapshot();

    const none = makeOccurrence({ number: '6001', affected: 5, teamsCount: 0, teams: [] });
    const one = makeOccurrence({ number: '6001', affected: 5, teamsCount: 1, teams: ['T1'] });
    const upEvents = buildEvents(prev, makeCurrent(prev, { occurrences: [one] }), [none], regionContext([]));
    expect(upEvents).toHaveLength(1);
    expect(upEvents[0]).toMatchObject({ type: 'occurrence_teams_up', severity: 'positive', delta: 1, previousValue: 0, currentValue: 1 });
    expect(upEvents[0].title).toBe('Equipes reforçadas na ocorrência #6001');
    expect(upEvents[0].description).toContain('0 → 1 equipe (T1)');

    const two = makeOccurrence({ number: '6001', affected: 5, teamsCount: 2, teams: ['T1', 'T2'] });
    const downEvents = buildEvents(prev, makeCurrent(prev, { occurrences: [one] }), [two], regionContext([]));
    expect(downEvents).toHaveLength(1);
    expect(downEvents[0]).toMatchObject({ type: 'occurrence_teams_down', severity: 'neutral', delta: -1 });
    expect(downEvents[0].title).toBe('Equipes reduzidas na ocorrência #6001');
    expect(downEvents[0].description).toContain('2 → 1 equipe (T1)');

    // realocação com mesmo número de equipes só é relevante para ocorrências com 10+ clientes
    const a = makeOccurrence({ number: '6002', affected: 10, teamsCount: 1, teams: ['T1'] });
    const b = makeOccurrence({ number: '6002', affected: 10, teamsCount: 1, teams: ['T2'] });
    const reassigned = buildEvents(prev, makeCurrent(prev, { occurrences: [b] }), [a], regionContext([]));
    expect(reassigned).toHaveLength(1);
    expect(reassigned[0]).toMatchObject({ type: 'occurrence_teams_reassigned', severity: 'neutral', delta: 0 });
    expect(reassigned[0].title).toBe('Equipe realocada na ocorrência #6002');
    expect(reassigned[0].metadata).toEqual({ teamsFrom: ['T1'], teamsTo: ['T2'] });

    const smallA = makeOccurrence({ number: '6003', affected: 1, teamsCount: 1, teams: ['T1'] });
    const smallB = makeOccurrence({ number: '6003', affected: 1, teamsCount: 1, teams: ['T2'] });
    expect(buildEvents(prev, makeCurrent(prev, { occurrences: [smallB] }), [smallA], regionContext([]))).toEqual([]);
  });

  it('destaca os maiores movimentos de municípios e bairros, separando pioras e melhoras', () => {
    const prev = makeSnapshot();
    const prevRegions = regionContext(
      [
        { key: 'A', name: 'RIO DE JANEIRO', affected: 10, occurrences: 2 },
        { key: 'B', name: 'NITEROI', affected: 20, occurrences: 1 },
        { key: 'C', name: 'MESQUITA', affected: 5, occurrences: 2 },
      ],
      [{ key: 'RIO DE JANEIRO|GAVEA', name: 'GAVEA', affected: 20, occurrences: 1 }],
    );
    const cur = makeCurrent(prev, {
      municipalities: [
        makeRegion({ key: 'A', name: 'RIO DE JANEIRO', affected: 25, occurrences: 4 }),
        makeRegion({ key: 'B', name: 'NITEROI', affected: 15, occurrences: 1 }),
        makeRegion({ key: 'C', name: 'MESQUITA', affected: 5, occurrences: 2 }),
      ],
      neighborhoods: [makeRegion({ key: 'RIO DE JANEIRO|GAVEA', name: 'GAVEA', affected: 35, occurrences: 2 })],
    });
    const events = buildEvents(prev, cur, [], prevRegions);
    const worseMun = events.find((e) => e.type === 'region_worse' && e.metadata && (e.metadata as { level?: string }).level === 'municipality')!;
    expect(worseMun.severity).toBe('negative');
    expect(worseMun.title).toBe('Piora no município Rio de Janeiro');
    expect(worseMun.previousValue).toBe(10);
    expect(worseMun.currentValue).toBe(25);
    expect(worseMun.delta).toBe(15);
    expect(worseMun.description).toContain('Rio de Janeiro — clientes sem energia 10 → 25 (+15) · ocorrências 2 → 4');

    const betterMun = events.find((e) => e.type === 'region_better' && e.metadata && (e.metadata as { level?: string }).level === 'municipality')!;
    expect(betterMun.severity).toBe('positive');
    expect(betterMun.title).toBe('Recuperação no município Niterói');
    expect(betterMun.delta).toBe(-5);
    expect(betterMun.description).toContain('clientes sem energia 20 → 15 (−5)');

    const worseNei = events.find((e) => e.type === 'region_worse' && e.metadata && (e.metadata as { level?: string }).level === 'neighborhood')!;
    expect(worseNei.title).toBe('Piora no bairro Gávea');
    expect(worseNei.description).toContain('Gávea · Rio de Janeiro — clientes sem energia 20 → 35 (+15) · ocorrências 1 → 2');
    // Mesquita não variou e não deve gerar evento
    expect(events.some((e) => e.entityKey === 'C')).toBe(false);
  });

  it('limita a seis pioras e seis melhoras por nível regional', () => {
    const prev = makeSnapshot();
    const previous = Array.from({ length: 9 }, (_, i) => ({ key: `M${i}`, name: `MUNICIPIO ${i}`, affected: 100, occurrences: 1 }));
    const worsening = previous.map((r, i) => makeRegion({ key: r.key, name: r.name, municipality: '', affected: 100 + (i + 1) * 10, occurrences: 1 }));
    const improving = previous.map((r, i) => makeRegion({ key: r.key, name: r.name, municipality: '', affected: 100 - (i + 1) * 5, occurrences: 1 }));
    const prevContext = regionContext(previous);

    const worseEvents = buildEvents(prev, makeCurrent(prev, { municipalities: worsening }), [], prevContext).filter((e) => e.scope === 'region');
    expect(worseEvents).toHaveLength(6);
    expect(worseEvents.every((e) => e.type === 'region_worse')).toBe(true);
    // as seis maiores altas: +90, +80, +70, +60, +50, +40
    expect(worseEvents.map((e) => e.delta)).toEqual([90, 80, 70, 60, 50, 40]);

    const betterEvents = buildEvents(prev, makeCurrent(prev, { municipalities: improving }), [], prevContext).filter((e) => e.scope === 'region');
    expect(betterEvents).toHaveLength(6);
    expect(betterEvents.every((e) => e.type === 'region_better')).toBe(true);
    expect(betterEvents.map((e) => e.delta)).toEqual([-45, -40, -35, -30, -25, -20]);
  });
});
