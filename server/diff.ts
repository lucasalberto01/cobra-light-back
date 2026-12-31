import { prettyName, situationKey, situationLabel } from '../shared/normalize';
import type { Occurrence, Snapshot } from '../shared/types';
import type { NormalizedRegion, NormalizedSnapshot } from './transform';

export interface NewEvent {
  type: string;
  severity: 'positive' | 'negative' | 'neutral' | 'info';
  scope: 'state' | 'region' | 'occurrence' | 'system';
  entityKey: string | null;
  entityName: string | null;
  occurrenceNumber: string | null;
  municipality: string | null;
  neighborhood: string | null;
  title: string;
  description: string;
  metric: string | null;
  previousValue: number | null;
  currentValue: number | null;
  delta: number | null;
  metadata: Record<string, unknown> | null;
}

const int = new Intl.NumberFormat('pt-BR');
const signed = (n: number): string => `${n > 0 ? '+' : n < 0 ? '−' : ''}${int.format(Math.abs(n))}`;
const dec = (n: number): string => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

function place(occ: { neighborhood: string; municipality: string }): string {
  return `${prettyName(occ.neighborhood)} · ${prettyName(occ.municipality)}`;
}

interface RegionSnapshotLike {
  key: string;
  name: string;
  municipality: string;
  affected: number;
  occurrences: number;
}

export interface RegionDiffContext {
  municipalities: RegionSnapshotLike[];
  neighborhoods: RegionSnapshotLike[];
}

export function regionSnapshotFromNormalized(regions: NormalizedRegion[]): RegionSnapshotLike[] {
  return regions.map((r) => ({ key: r.key, name: r.name, municipality: r.municipality, affected: r.affected, occurrences: r.occurrences }));
}

/**
 * Gera os eventos de mudança entre duas fotografias. Se `prev` for nulo (primeira coleta),
 * nenhum evento é gerado para não inundar a linha do tempo com 2 mil "novas ocorrências".
 */
export function buildEvents(
  prev: Snapshot | null,
  cur: NormalizedSnapshot,
  prevOccurrences: Occurrence[],
  prevRegions: RegionDiffContext | null,
): NewEvent[] {
  if (!prev) return [];
  const events: NewEvent[] = [];
  const curOccurrences = cur.occurrences;
  const prevByNumber = new Map(prevOccurrences.map((o) => [o.number, o]));
  const curByNumber = new Map(curOccurrences.map((o) => [o.number, o]));

  // ---------- Estado ----------
  const stateChanges: string[] = [];
  if (cur.customersAffected !== prev.customersAffected) {
    stateChanges.push(`clientes sem energia ${int.format(prev.customersAffected)} → ${int.format(cur.customersAffected)} (${signed(cur.customersAffected - prev.customersAffected)})`);
  }
  if (cur.occurrencesCount !== prev.occurrencesCount) {
    stateChanges.push(`ocorrências ${int.format(prev.occurrencesCount)} → ${int.format(cur.occurrencesCount)} (${signed(cur.occurrencesCount - prev.occurrencesCount)})`);
  }
  if (cur.teamsCount !== prev.teamsCount) {
    stateChanges.push(`equipes ${int.format(prev.teamsCount)} → ${int.format(cur.teamsCount)} (${signed(cur.teamsCount - prev.teamsCount)})`);
  }
  if (Math.abs(cur.chi - prev.chi) >= 0.01) {
    stateChanges.push(`CHI ${dec(prev.chi)} → ${dec(cur.chi)} (${signed(Number((cur.chi - prev.chi).toFixed(2)))})`);
  }
  const affectedDelta = cur.customersAffected - prev.customersAffected;
  if (stateChanges.length) {
    events.push({
      type: 'state_change',
      severity: affectedDelta < 0 ? 'positive' : affectedDelta > 0 ? 'negative' : 'neutral',
      scope: 'state',
      entityKey: 'RJ',
      entityName: 'Rio de Janeiro',
      occurrenceNumber: null,
      municipality: null,
      neighborhood: null,
      title:
        affectedDelta < 0
          ? 'Menos clientes sem energia no estado'
          : affectedDelta > 0
            ? 'Mais clientes sem energia no estado'
            : 'Indicadores do estado atualizados',
      description: stateChanges.join(' · '),
      metric: 'affected',
      previousValue: prev.customersAffected,
      currentValue: cur.customersAffected,
      delta: affectedDelta,
      metadata: {
        before: {
          affected: prev.customersAffected,
          occurrences: prev.occurrencesCount,
          teams: prev.teamsCount,
          chi: prev.chi,
          pctWithPower: prev.pctWithPower,
        },
        after: {
          affected: cur.customersAffected,
          occurrences: cur.occurrencesCount,
          teams: cur.teamsCount,
          chi: cur.chi,
          pctWithPower: cur.pctWithPower,
        },
      },
    });
  }

  // ---------- Ocorrências ----------
  for (const occ of curOccurrences) {
    const before = prevByNumber.get(occ.number);
    if (!before) {
      events.push({
        type: 'occurrence_new',
        severity: occ.affected >= 10 ? 'negative' : 'info',
        scope: 'occurrence',
        entityKey: occ.number,
        entityName: occ.number,
        occurrenceNumber: occ.number,
        municipality: occ.municipality,
        neighborhood: occ.neighborhood,
        title: `Nova ocorrência #${occ.number}`,
        description: `${place(occ)} — ${situationLabel(occ.situation)} · ${int.format(occ.affected)} cliente${occ.affected === 1 ? '' : 's'} afetado${occ.affected === 1 ? '' : 's'} · ${occ.type === 'PROGRAMADA' ? 'programada' : 'não programada'}`,
        metric: 'affected',
        previousValue: 0,
        currentValue: occ.affected,
        delta: occ.affected,
        metadata: { situation: occ.situation, type: occ.type, teams: occ.teams },
      });
      continue;
    }

    const prevSit = situationKey(before.situation);
    const curSit = situationKey(occ.situation);
    if (prevSit !== curSit) {
      const order: Record<string, number> = { EM_PREPARACAO: 1, EM_DESLOCAMENTO: 2, EM_EXECUCAO: 3, CONCLUIDA: 4, NORMALIZADA: 4, ENCERRADA: 4 };
      const progressed = (order[curSit] ?? 0) > (order[prevSit] ?? 0);
      events.push({
        type: 'occurrence_status',
        severity: progressed ? 'positive' : 'neutral',
        scope: 'occurrence',
        entityKey: occ.number,
        entityName: occ.number,
        occurrenceNumber: occ.number,
        municipality: occ.municipality,
        neighborhood: occ.neighborhood,
        title: progressed
          ? `Ocorrência #${occ.number} avançou para ${situationLabel(occ.situation).toLowerCase()}`
          : `Situação alterada na ocorrência #${occ.number}`,
        description: `${place(occ)} — ${situationLabel(before.situation)} → ${situationLabel(occ.situation)}`,
        metric: null,
        previousValue: null,
        currentValue: null,
        delta: null,
        metadata: { from: before.situation, to: occ.situation, affected: occ.affected },
      });
    }

    const affectedDelta = occ.affected - before.affected;
    if (affectedDelta !== 0) {
      const up = affectedDelta > 0;
      events.push({
        type: up ? 'occurrence_affected_up' : 'occurrence_affected_down',
        severity: up ? 'negative' : 'positive',
        scope: 'occurrence',
        entityKey: occ.number,
        entityName: occ.number,
        occurrenceNumber: occ.number,
        municipality: occ.municipality,
        neighborhood: occ.neighborhood,
        title: up
          ? `Mais clientes atingidos na ocorrência #${occ.number}`
          : `Menos clientes atingidos na ocorrência #${occ.number}`,
        description: `${place(occ)} — ${int.format(before.affected)} → ${int.format(occ.affected)} clientes (${signed(affectedDelta)})`,
        metric: 'affected',
        previousValue: before.affected,
        currentValue: occ.affected,
        delta: affectedDelta,
        metadata: { situation: occ.situation },
      });
    }

    const teamsBefore = [...(before.teams ?? [])].sort().join(',');
    const teamsAfter = [...(occ.teams ?? [])].sort().join(',');
    if (before.teamsCount !== occ.teamsCount) {
      const increased = occ.teamsCount > before.teamsCount;
      events.push({
        type: increased ? 'occurrence_teams_up' : 'occurrence_teams_down',
        severity: increased ? 'positive' : 'neutral',
        scope: 'occurrence',
        entityKey: occ.number,
        entityName: occ.number,
        occurrenceNumber: occ.number,
        municipality: occ.municipality,
        neighborhood: occ.neighborhood,
        title: increased
          ? `Equipes reforçadas na ocorrência #${occ.number}`
          : `Equipes reduzidas na ocorrência #${occ.number}`,
        description: `${place(occ)} — ${before.teamsCount} → ${occ.teamsCount} equipe${occ.teamsCount === 1 ? '' : 's'}${occ.teams.length ? ` (${occ.teams.join(', ')})` : ''}`,
        metric: 'teams',
        previousValue: before.teamsCount,
        currentValue: occ.teamsCount,
        delta: occ.teamsCount - before.teamsCount,
        metadata: { teamsFrom: before.teams ?? [], teamsTo: occ.teams ?? [] },
      });
    } else if (teamsBefore !== teamsAfter && occ.affected >= 10) {
      events.push({
        type: 'occurrence_teams_reassigned',
        severity: 'neutral',
        scope: 'occurrence',
        entityKey: occ.number,
        entityName: occ.number,
        occurrenceNumber: occ.number,
        municipality: occ.municipality,
        neighborhood: occ.neighborhood,
        title: `Equipe realocada na ocorrência #${occ.number}`,
        description: `${place(occ)} — ${(before.teams ?? []).join(', ') || 'sem equipe'} → ${(occ.teams ?? []).join(', ') || 'sem equipe'} · ${int.format(occ.affected)} clientes afetados`,
        metric: 'teams',
        previousValue: before.teamsCount,
        currentValue: occ.teamsCount,
        delta: 0,
        metadata: { teamsFrom: before.teams ?? [], teamsTo: occ.teams ?? [] },
      });
    }
  }

  for (const before of prevOccurrences) {
    if (curByNumber.has(before.number)) continue;
    events.push({
      type: 'occurrence_closed',
      severity: 'positive',
      scope: 'occurrence',
      entityKey: before.number,
      entityName: before.number,
      occurrenceNumber: before.number,
      municipality: before.municipality,
      neighborhood: before.neighborhood,
      title: `Ocorrência #${before.number} saiu da lista ativa`,
      description: `${place(before)} — não aparece mais na relação ativa da Light (${int.format(before.affected)} cliente${before.affected === 1 ? '' : 's'} afetado${before.affected === 1 ? '' : 's'} antes)`,
      metric: 'affected',
      previousValue: before.affected,
      currentValue: 0,
      delta: -before.affected,
      metadata: { lastSituation: before.situation, durationHours: before.durationHours },
    });
  }

  // ---------- Movimentação regional ----------
  if (prevRegions) {
    addRegionMovers(events, 'municipality', prevRegions.municipalities, cur.municipalities, 6);
    addRegionMovers(events, 'neighborhood', prevRegions.neighborhoods, cur.neighborhoods, 6);
  }

  return events;
}

function addRegionMovers(
  events: NewEvent[],
  level: 'municipality' | 'neighborhood',
  previous: RegionSnapshotLike[],
  current: NormalizedRegion[],
  limit: number,
): void {
  if (!previous.length) return;
  const prevMap = new Map(previous.map((r) => [r.key, r]));
  const movers = current
    .map((region) => {
      const before = prevMap.get(region.key);
      if (!before) return null;
      return { region, before, delta: region.affected - before.affected };
    })
    .filter((item): item is { region: NormalizedRegion; before: RegionSnapshotLike; delta: number } => item !== null && item.delta !== 0);

  const worse = movers.filter((m) => m.delta > 0).sort((a, b) => b.delta - a.delta || b.region.affected - a.region.affected).slice(0, limit);
  const better = movers.filter((m) => m.delta < 0).sort((a, b) => a.delta - b.delta || a.region.affected - b.region.affected).slice(0, limit);

  const push = (item: (typeof movers)[number], improving: boolean) => {
    const { region, before, delta } = item;
    const isNeighborhood = level === 'neighborhood';
    const placeName = isNeighborhood ? `${prettyName(region.name)} · ${prettyName(region.municipality)}` : prettyName(region.name);
    const what = isNeighborhood ? 'bairro' : 'município';
    events.push({
      type: improving ? 'region_better' : 'region_worse',
      severity: improving ? 'positive' : 'negative',
      scope: 'region',
      entityKey: region.key,
      entityName: region.name,
      occurrenceNumber: null,
      municipality: region.municipality,
      neighborhood: isNeighborhood ? region.name : null,
      title: improving ? `Recuperação no ${what} ${prettyName(region.name)}` : `Piora no ${what} ${prettyName(region.name)}`,
      description: `${placeName} — clientes sem energia ${int.format(before.affected)} → ${int.format(region.affected)} (${signed(delta)}) · ocorrências ${int.format(before.occurrences)} → ${int.format(region.occurrences)}`,
      metric: 'affected',
      previousValue: before.affected,
      currentValue: region.affected,
      delta,
      metadata: {
        level,
        key: region.key,
        before: { affected: before.affected, occurrences: before.occurrences },
        after: { affected: region.affected, occurrences: region.occurrences },
      },
    });
  };

  for (const item of worse) push(item, false);
  for (const item of better) push(item, true);
}
