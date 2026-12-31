import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Testa a carga das equipes ao longo do tempo e a detecção de saídas intermediárias
 * (quando a equipe some de uma coleta e volta para a mesma ocorrência depois).
 * Usa um SQLite temporário próprio, sem tocar no banco de desenvolvimento.
 */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobra-light-team-activity-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'team-activity-test.db');

let dbRun: typeof import('../server/db')['dbRun'];
let closeDatabase: typeof import('../server/db')['closeDatabase'];
let analytics: typeof import('../server/analytics');
let ApiError: typeof import('../server/errors').ApiError;

const T1 = '2026-12-31T16:00:00.000Z';
const T2 = '2026-12-31T16:25:00.000Z';
const T3 = '2026-12-31T16:50:00.000Z';
const T4 = '2026-12-31T17:15:00.000Z';
const T5 = '2026-12-31T17:30:00.000Z';

async function seed() {
  const insSnapshot = `INSERT INTO snapshots (
      id, collected_at, source_updated_at, state_updated_at, municipalities_updated_at, neighborhoods_updated_at,
      customers_affected, customers_total, pct_with_power, occurrences_count, teams_count, chi, duration_hours, status, duration_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  for (const [id, at] of [T1, T2, T3, T4, T5].entries()) {
    await dbRun(insSnapshot, [id + 1, at, T1, T1, T1, T1, 100, 10_000, 99, 1, 1, 10, 1, 'Normal', 100]);
  }

  const insOcc = `INSERT INTO occurrences (
      snapshot_id, number, municipality_key, municipality, neighborhood_key, neighborhood, type, situation,
      affected, reported_at, duration_hours, chi, teams_count, teams_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const rio = ['RIO DE JANEIRO', 'RIO DE JANEIRO', 'RIO DE JANEIRO|GAVEA', 'GAVEA'];
  const niteroi = ['NITEROI', 'NITERÓI', 'NITEROI|CENTRO', 'CENTRO'];
  // X1 aparece em 2001 nas coletas 1, 2 e 4: some na 3 (saída intermediária) e a ocorrência sai da lista na 5.
  await dbRun(insOcc, [1, '2001', ...rio, 'NAO PROGRAMADA', 'EM EXECUCAO', 10, T1, 1.0, 10, 1, '["X1"]', 'Normal']);
  await dbRun(insOcc, [2, '2001', ...rio, 'NAO PROGRAMADA', 'EM EXECUCAO', 12, T1, 1.0, 10, 2, '["X1","X2"]', 'Normal']);
  // X3 está em 2003 nas coletas 3, 4 e 5; na 5 a X1 também passa a atender essa ocorrência.
  await dbRun(insOcc, [3, '2003', ...niteroi, 'NAO PROGRAMADA', 'EM EXECUCAO', 5, T3, 0.5, 5, 1, '["X3"]', 'Normal']);
  await dbRun(insOcc, [4, '2001', ...rio, 'NAO PROGRAMADA', 'EM EXECUCAO', 8, T1, 1.5, 12, 1, '["X1"]', 'Normal']);
  await dbRun(insOcc, [4, '2003', ...niteroi, 'NAO PROGRAMADA', 'EM EXECUCAO', 5, T3, 1.0, 5, 1, '["X3"]', 'Normal']);
  await dbRun(insOcc, [5, '2003', ...niteroi, 'NAO PROGRAMADA', 'EM EXECUCAO', 6, T3, 1.2, 6, 2, '["X1","X3"]', 'Normal']);
}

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

beforeAll(async () => {
  const dbModule = await import('../server/db');
  dbRun = dbModule.dbRun;
  closeDatabase = dbModule.closeDatabase;
  analytics = await import('../server/analytics');
  ApiError = (await import('../server/errors')).ApiError;
  await seed();
});

afterAll(async () => {
  await closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('equipes: carga ao longo do tempo e reentradas', () => {
  it('registra saída intermediária quando a equipe some de uma coleta e volta depois', async () => {
    const x1 = await analytics.getTeamDetail('X1');
    expect(x1.occurrences.map((o) => o.number).sort()).toEqual(['2001', '2003']);
    const occurrence2001 = x1.occurrences.find((o) => o.number === '2001')!;
    expect(occurrence2001).toMatchObject({
      appearances: 3,
      visits: 2,
      active: false,
      enteredAt: T1,
      leftAt: T5,
    });
    // X1: entra em 2001 (T1), sai (T3), volta (T4), sai quando 2001 deixa a lista (T5) e entra em 2003 (T5).
    expect(x1.movementCounts).toEqual({ entries: 3, exits: 2 });
    expect(x1.movements.map((m) => [m.type, m.at, m.occurrenceNumber, m.snapshotId])).toEqual([
      ['entered', T5, '2003', 5],
      ['left', T5, '2001', 5],
      ['entered', T4, '2001', 4],
      ['left', T3, '2001', 3],
      ['entered', T1, '2001', 1],
    ]);

    // A ocorrência 2003 está em execução e ativa: fica sempre antes do histórico encerrado.
    expect(x1.occurrences.map((o) => o.number)).toEqual(['2003', '2001']);
    expect(x1.team.fieldOccurrences).toBe(1);
    expect(x1.places.find((p) => p.neighborhood === 'GAVEA')).toMatchObject({ fieldOccurrences: 0 });
    expect(x1.places.find((p) => p.neighborhood === 'CENTRO')).toMatchObject({ fieldOccurrences: 1 });

    const x2 = await analytics.getTeamDetail('X2');
    expect(x2.movementCounts).toEqual({ entries: 1, exits: 1 });
    expect(x2.movements.map((m) => [m.type, m.at, m.snapshotId])).toEqual([
      ['left', T3, 3],
      ['entered', T2, 2],
    ]);
  });

  it('monta a série de carga de uma equipe com zero nas coletas em que não aparecia', async () => {
    const all = await analytics.getTeamActivity('X1', 'all');
    expect(all.team).toBe('X1');
    expect(all.range).toBe('all');
    expect(all.points.map((p) => [p.snapshotId, p.occurrences, p.affected])).toEqual([
      [1, 1, 10],
      [2, 1, 12],
      [3, 0, 0],
      [4, 1, 8],
      [5, 1, 6],
    ]);
    expect(all).toMatchObject({ snapshotsInRange: 5, totalSnapshots: 5, historyStartsAt: T1, firstAt: T1, lastAt: T5 });

    const lastHour = await analytics.getTeamActivity('X1', '1h');
    expect(lastHour.points.map((p) => p.snapshotId)).toEqual([3, 4, 5]);
    expect(lastHour.points.map((p) => p.occurrences)).toEqual([0, 1, 1]);
    expect(lastHour).toMatchObject({ snapshotsInRange: 3, totalSnapshots: 5, historyStartsAt: T1, firstAt: T3, lastAt: T5 });

    const fallback = await analytics.getTeamActivity('X1');
    expect(fallback.range).toBe('24h');
    expect(fallback.points).toHaveLength(5);

    const x2 = await analytics.getTeamActivity('X2', 'all');
    expect(x2.points.map((p) => p.occurrences)).toEqual([0, 1, 0, 0, 0]);
  });

  it('monta a série geral de equipes ativas e respeita o recorte regional', async () => {
    const all = await analytics.getTeamsActivity({ range: 'all' });
    expect(all.points.map((p) => [p.snapshotId, p.activeTeams, p.assignments])).toEqual([
      [1, 1, 1],
      [2, 2, 2],
      [3, 1, 1],
      [4, 2, 2],
      [5, 2, 2],
    ]);
    expect(all).toMatchObject({ range: 'all', snapshotsInRange: 5, totalSnapshots: 5, historyStartsAt: T1, firstAt: T1, lastAt: T5 });

    const lastHour = await analytics.getTeamsActivity({ range: '1h' });
    expect(lastHour.points.map((p) => [p.snapshotId, p.activeTeams])).toEqual([
      [3, 1],
      [4, 2],
      [5, 2],
    ]);
    expect(lastHour).toMatchObject({ snapshotsInRange: 3, totalSnapshots: 5, firstAt: T3, lastAt: T5 });

    const gavea = await analytics.getTeamsActivity({ range: 'all', neighborhood: 'RIO DE JANEIRO|GAVEA' });
    expect(gavea.points.map((p) => [p.activeTeams, p.assignments])).toEqual([
      [1, 1],
      [2, 2],
      [0, 0],
      [1, 1],
      [0, 0],
    ]);

    const niteroi = await analytics.getTeamsActivity({ range: 'all', municipality: 'NITEROI' });
    expect(niteroi.points.map((p) => [p.activeTeams, p.assignments])).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
      [1, 1],
      [2, 2],
    ]);
  });

  it('valida período, código de equipe e equipe inexistente', async () => {
    await expectApiError(async () => analytics.getTeamsActivity({ range: 'ontem' }), 400, 'Período inválido');
    await expectApiError(async () => analytics.getTeamActivity('X1', 'ontem'), 400, 'Período inválido');
    await expectApiError(async () => analytics.getTeamActivity('X1%'), 400, 'Código de equipe inválido');
    await expectApiError(async () => analytics.getTeamActivity('ZZZ999', 'all'), 404, 'Equipe não encontrada');
  });
});
