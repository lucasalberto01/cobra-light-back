import {
  neighborhoodKey,
  normalizeMunicipality,
  prettyName,
  resolveGeoKey,
  situationKey,
} from '../shared/normalize';
import type { Occurrence, RegionMetrics } from '../shared/types';
import type { GeoIndex } from './geo-index';
import { parseLightDate, type LightBundle, type LightOccurrence } from './light';

export interface NormalizedOccurrence extends Occurrence {}

export interface NormalizedRegion extends RegionMetrics {
  key: string;
  name: string;
  municipality: string;
  municipalityKey: string;
  geoKey?: string | null;
  matched?: boolean;
  sourceUpdatedAt: string | null;
}

export interface NormalizedSnapshot {
  collectedAt: string;
  sourceUpdatedAt: string | null;
  stateUpdatedAt: string | null;
  municipalitiesUpdatedAt: string | null;
  neighborhoodsUpdatedAt: string | null;
  customersAffected: number;
  customersTotal: number;
  pctWithPower: number;
  occurrencesCount: number;
  teamsCount: number;
  chi: number;
  durationHours: number;
  status: string;
  municipalities: NormalizedRegion[];
  neighborhoods: NormalizedRegion[];
  occurrences: NormalizedOccurrence[];
  consistency: {
    stateOccurrences: number;
    municipalityOccurrences: number;
    normalizedOccurrences: number;
    neighborhoodTotals: number;
    affectedFromNeighborhoods: number;
  };
}

const num = (value: unknown, fallback = 0): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

function teamsOf(occ: LightOccurrence): string[] {
  const raw = Array.isArray(occ.equipes) ? occ.equipes.map(String) : [];
  return raw.filter(Boolean);
}

function normalizeOccurrence(
  occ: LightOccurrence,
  municipality: string,
  fallbackNeighborhood?: string,
): NormalizedOccurrence | null {
  const number = String(occ.numeroOcorrencia ?? '').trim();
  if (!number) return null;
  const municipalityRaw = municipality.trim();
  const neighborhood = String(occ.bairro ?? fallbackNeighborhood ?? 'Não informado').trim() || 'Não informado';
  const teams = teamsOf(occ);
  const affected = Math.max(0, Math.round(num(occ.qtdConsumidorAtingido)));
  const duration = occ.duracao === null || occ.duracao === undefined ? null : num(occ.duracao, 0);
  return {
    number,
    municipality: municipalityRaw,
    municipalityKey: normalizeMunicipality(municipalityRaw),
    neighborhood,
    neighborhoodKey: neighborhoodKey(municipalityRaw, neighborhood),
    type: String(occ.tipoOcorrencia ?? 'NAO PROGRAMADA').trim() || 'NAO PROGRAMADA',
    situation: String(occ.situacaoOcorrencia ?? 'EM PREPARACAO').trim() || 'EM PREPARACAO',
    situationKey: situationKey(occ.situacaoOcorrencia),
    affected,
    reportedAt: parseLightDate(occ.dataHoraReclamacao ?? null),
    durationHours: duration,
    chi: num(occ.chi),
    teamsCount: teams.length || Math.max(0, Math.round(num(occ.totalEquipes))),
    teams,
    status: String(occ.status ?? 'Normal').trim() || 'Normal',
  };
}

interface RegionAggregate {
  key: string;
  name: string;
  municipality: string;
  municipalityKey: string;
  occurrences: number;
  affected: number;
  clients: number;
  chi: number;
  durationHours: number;
  teams: number;
  status: string;
  pctWithPower: number;
  sourceUpdatedAt: string | null;
  geoKey?: string | null;
  matched?: boolean;
}

export function buildNormalizedSnapshot(bundle: LightBundle, geo: GeoIndex, collectedAt = new Date().toISOString()): NormalizedSnapshot {
  const { state, municipalities, neighborhoods } = bundle;

  // ---------- Ocorrências: fonte principal = lista por município (inclui todas) ----------
  const occMap = new Map<string, NormalizedOccurrence>();
  let municipalityOccurrences = 0;
  const municipalityNames = new Map<string, string>();
  for (const municipality of municipalities) {
    municipalityNames.set(normalizeMunicipality(municipality.municipio), municipality.municipio);
    for (const raw of municipality.ocorrencias ?? []) {
      municipalityOccurrences++;
      const occ = normalizeOccurrence(raw, municipality.municipio);
      if (occ && !occMap.has(occ.number)) occMap.set(occ.number, occ);
    }
  }
  // Complementa com ocorrências que só aparecem na lista por bairro.
  for (const neighborhood of neighborhoods) {
    for (const raw of neighborhood.ocorrencias ?? []) {
      const number = String(raw.numeroOcorrencia ?? '').trim();
      if (!number || occMap.has(number)) continue;
      const occ = normalizeOccurrence(raw, neighborhood.municipio, raw.bairro ?? neighborhood.bairro);
      if (occ) occMap.set(number, occ);
    }
  }
  const occurrences = [...occMap.values()];

  // A lista por bairro não traz total de equipes; derivamos os vínculos de equipe
  // a partir das ocorrências detalhadas (soma de equipes por ocorrência no bairro).
  const teamsByNeighborhood = new Map<string, number>();
  for (const occ of occurrences) {
    teamsByNeighborhood.set(occ.neighborhoodKey, (teamsByNeighborhood.get(occ.neighborhoodKey) ?? 0) + occ.teamsCount);
  }

  // ---------- Municípios ----------
  const munAgg = new Map<string, RegionAggregate>();
  for (const item of municipalities) {
    const key = normalizeMunicipality(item.municipio);
    if (!key) continue;
    const existing = munAgg.get(key);
    const updatedAt = parseLightDate(item.atualizadoEm);
    if (existing) {
      existing.occurrences += num(item.totalOcorrencias);
      existing.affected += num(item.totalConsumidoresAtingidos);
      existing.clients = Math.max(existing.clients, num(item.totalClientesMunicipio));
      existing.chi += num(item.totalChi);
      existing.durationHours += num(item.tempoIndisponibilidadeHoras);
      existing.teams += num(item.totalEquipes);
    } else {
      munAgg.set(key, {
        key,
        name: item.municipio.trim(),
        municipality: item.municipio.trim(),
        municipalityKey: key,
        occurrences: num(item.totalOcorrencias),
        affected: num(item.totalConsumidoresAtingidos),
        clients: num(item.totalClientesMunicipio),
        chi: num(item.totalChi),
        durationHours: num(item.tempoIndisponibilidadeHoras),
        teams: num(item.totalEquipes),
        status: String(item.status ?? 'Normal'),
        pctWithPower: num(item.percentualComEnergia),
        sourceUpdatedAt: updatedAt,
      });
    }
  }
  const normalizedMunicipalities: NormalizedRegion[] = [...munAgg.values()].map((item) => ({
    key: item.key,
    name: item.name,
    municipality: item.municipality,
    municipalityKey: item.municipalityKey,
    occurrences: Math.round(item.occurrences),
    affected: Math.round(item.affected),
    clients: Math.round(item.clients),
    pctWithPower: item.clients > 0 ? 100 - (item.affected / item.clients) * 100 : item.pctWithPower,
    pctImpacted: item.clients > 0 ? (item.affected / item.clients) * 100 : 0,
    chi: item.chi,
    durationHours: item.durationHours,
    teams: Math.round(item.teams),
    status: item.status,
    sourceUpdatedAt: item.sourceUpdatedAt,
  }));

  // ---------- Bairros ----------
  const neiAgg = new Map<string, RegionAggregate>();
  for (const item of neighborhoods) {
    const munKey = normalizeMunicipality(item.municipio);
    const rawName = String(item.bairro ?? '').trim();
    if (!munKey || !rawName) continue;
    const key = neighborhoodKey(item.municipio, rawName);
    const gKey = resolveGeoKey(item.municipio, rawName);
    const matched = geo.keys.has(gKey);
    const updatedAt = parseLightDate(item.atualizadoEm);
    const existing = neiAgg.get(key);
    if (existing) {
      existing.occurrences += num(item.totalOcorrencias);
      existing.affected += num(item.clientesSemEnergia);
      existing.chi += num(item.totalChi);
      existing.durationHours += num(item.tempoIndisponibilidadeHoras);
    } else {
      const munName = municipalityNames.get(munKey) ?? item.municipio.trim();
      const clients = num(item.totalClientes);
      const affected = num(item.clientesSemEnergia);
      neiAgg.set(key, {
        key,
        name: rawName,
        municipality: munName,
        municipalityKey: munKey,
        occurrences: num(item.totalOcorrencias),
        affected,
        clients,
        chi: num(item.totalChi),
        durationHours: num(item.tempoIndisponibilidadeHoras),
        teams: teamsByNeighborhood.get(key) ?? 0,
        status: String(item.status ?? 'Normal'),
        pctWithPower: num(item.percentualClientesComEnergia),
        sourceUpdatedAt: updatedAt,
        geoKey: matched ? gKey : null,
        matched,
      });
    }
  }
  const normalizedNeighborhoods: NormalizedRegion[] = [...neiAgg.values()].map((item) => ({
    key: item.key,
    name: item.name,
    municipality: item.municipality,
    municipalityKey: item.municipalityKey,
    geoKey: item.geoKey ?? null,
    matched: Boolean(item.matched),
    occurrences: Math.round(item.occurrences),
    affected: Math.round(item.affected),
    clients: Math.round(item.clients),
    // O percentual do bairro na API usa o total de clientes do MUNICÍPIO como denominador.
    // Aqui calculamos o impacto local dividindo pelos clientes informados para o próprio bairro.
    pctImpacted: item.clients > 0 ? (item.affected / item.clients) * 100 : 0,
    pctWithPower: item.pctWithPower,
    chi: item.chi,
    durationHours: item.durationHours,
    teams: item.teams,
    status: item.status,
    sourceUpdatedAt: item.sourceUpdatedAt,
  }));

  const stateUpdatedAt = parseLightDate(state.atualizadoEm);
  const municipalitiesUpdatedAt = municipalities.reduce<string | null>((max, item) => {
    const parsed = parseLightDate(item.atualizadoEm);
    return parsed && (!max || Date.parse(parsed) > Date.parse(max)) ? parsed : max;
  }, null);
  const neighborhoodsUpdatedAt = neighborhoods.reduce<string | null>((max, item) => {
    const parsed = parseLightDate(item.atualizadoEm);
    return parsed && (!max || Date.parse(parsed) > Date.parse(max)) ? parsed : max;
  }, null);

  return {
    collectedAt,
    sourceUpdatedAt: stateUpdatedAt,
    stateUpdatedAt,
    municipalitiesUpdatedAt,
    neighborhoodsUpdatedAt,
    customersAffected: Math.round(num(state.totalConsumidoresAtingidos)),
    customersTotal: Math.round(num(state.totalClientesConcessao)),
    pctWithPower: num(state.percentualComEnergia),
    occurrencesCount: Math.round(num(state.totalOcorrencias)),
    teamsCount: Math.round(num(state.totalEquipes)),
    chi: num(state.totalChi),
    durationHours: num(state.tempoIndisponibilidadeHoras),
    status: String(state.status ?? 'Normal'),
    municipalities: normalizedMunicipalities,
    neighborhoods: normalizedNeighborhoods,
    occurrences,
    consistency: {
      stateOccurrences: Math.round(num(state.totalOcorrencias)),
      municipalityOccurrences,
      normalizedOccurrences: occurrences.length,
      neighborhoodTotals: normalizedNeighborhoods.reduce((sum, item) => sum + item.occurrences, 0),
      affectedFromNeighborhoods: normalizedNeighborhoods.reduce((sum, item) => sum + item.affected, 0),
    },
  };
}

export function regionDisplayName(region: { name: string; municipality?: string | null }, level: 'municipality' | 'neighborhood'): string {
  return level === 'neighborhood' && region.municipality
    ? `${prettyName(region.name)} · ${prettyName(region.municipality)}`
    : prettyName(region.name);
}
