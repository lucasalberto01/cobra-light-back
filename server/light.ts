export const LIGHT_BASE_URL = (process.env.LIGHT_BASE_URL ?? 'https://mapa-ocorrencias.light.com.br').replace(/\/$/, '');

export const LIGHT_PATHS = {
  state: '/chi/totalizador/estado/RJ',
  municipalities: '/chi/ocorrencias/municipio',
  neighborhoods: '/chi/ocorrencias/bairro',
  geo: '/bairros.geojson',
} as const;

export interface LightOccurrence {
  numeroOcorrencia: string;
  bairro?: string;
  tipoOcorrencia?: string;
  situacaoOcorrencia?: string;
  qtdConsumidorAtingido?: number;
  dataHoraReclamacao?: string | null;
  duracao?: number | null;
  chi?: number;
  status?: string;
  totalEquipes?: number;
  equipes?: string[];
}

export interface LightMunicipality {
  _id?: string;
  municipio: string;
  totalOcorrencias: number;
  totalConsumidoresAtingidos: number;
  totalClientesMunicipio: number;
  percentualComEnergia: number;
  totalChi: number;
  tempoIndisponibilidadeHoras: number;
  totalEquipes: number;
  status: string;
  atualizadoEm?: string;
  ocorrencias?: LightOccurrence[];
}

export interface LightNeighborhood {
  _id?: string;
  municipio: string;
  bairro: string;
  totalOcorrencias: number;
  clientesSemEnergia: number;
  totalClientes: number;
  percentualImpactados?: number;
  percentualClientesComEnergia: number;
  totalChi: number;
  tempoIndisponibilidadeHoras: number;
  status: string;
  atualizadoEm?: string;
  ocorrencias?: LightOccurrence[];
}

export interface LightState {
  estado: string;
  totalConsumidoresAtingidos: number;
  totalClientesConcessao: number;
  percentualComEnergia: number;
  totalEquipes: number;
  totalOcorrencias: number;
  totalChi: number;
  tempoIndisponibilidadeHoras: number;
  status: string;
  atualizadoEm?: string;
}

export interface SourceFetch {
  key: string;
  label: string;
  url: string;
  description: string;
  latencyMs: number | null;
  bytes: number | null;
  ok: boolean;
  updatedAt: string | null;
  records: number | null;
}

export interface LightBundle {
  state: LightState;
  municipalities: LightMunicipality[];
  neighborhoods: LightNeighborhood[];
  sources: SourceFetch[];
}

/** Converte "31/12/2026 14:13:55" (horário de Brasília) para ISO UTC. */
export function parseLightDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const raw = String(value).trim();
  const br = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (br) {
    const [, dd, mm, yyyy, hh, mi, ss] = br;
    const iso = `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss ?? '00'}-03:00`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function maxIso(values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const value of values) {
    if (!value) continue;
    if (!best || Date.parse(value) > Date.parse(best)) best = value;
  }
  return best;
}

async function fetchWithRetry<T>(url: string): Promise<{ data: T; latencyMs: number; bytes: number }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = performance.now();
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json, */*;q=0.8',
          'User-Agent': 'cobra-light/1.0 (monitoramento público de ocorrências)',
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = await res.arrayBuffer();
      const text = new TextDecoder('utf-8').decode(buffer);
      let data: T;
      try {
        data = JSON.parse(text) as T;
      } catch {
        throw new Error('Resposta não é um JSON válido');
      }
      return { data, latencyMs: Math.round(performance.now() - started), bytes: buffer.byteLength };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Falha desconhecida');
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'tempo esgotado';
    return error.message;
  }
  return String(error);
}

/**
 * Busca as três fontes JSON da Light em paralelo. Se qualquer uma falhar após
 * as tentativas, lança erro com a fonte que falhou (não gravamos snapshot parcial).
 */
export async function fetchLightBundle(): Promise<LightBundle> {
  const urls = {
    state: `${LIGHT_BASE_URL}${LIGHT_PATHS.state}`,
    municipalities: `${LIGHT_BASE_URL}${LIGHT_PATHS.municipalities}`,
    neighborhoods: `${LIGHT_BASE_URL}${LIGHT_PATHS.neighborhoods}`,
  };
  const labels = {
    state: 'Totalizador do estado',
    municipalities: 'Ocorrências por município',
    neighborhoods: 'Ocorrências por bairro',
  } as const;

  const results = await Promise.allSettled([
    fetchWithRetry<LightState>(urls.state),
    fetchWithRetry<LightMunicipality[]>(urls.municipalities),
    fetchWithRetry<LightNeighborhood[]>(urls.neighborhoods),
  ]);
  const keys = ['state', 'municipalities', 'neighborhoods'] as const;
  const failures: string[] = [];
  const sources: SourceFetch[] = [];

  results.forEach((result, index) => {
    const key = keys[index];
    if (result.status === 'fulfilled') {
      sources.push({
        key,
        label: labels[key],
        url: urls[key],
        description: '',
        latencyMs: result.value.latencyMs,
        bytes: result.value.bytes,
        ok: true,
        updatedAt: new Date().toISOString(),
        records: Array.isArray(result.value.data) ? result.value.data.length : 1,
      });
    } else {
      failures.push(`${labels[key]}: ${describeError(result.reason)}`);
      sources.push({
        key,
        label: labels[key],
        url: urls[key],
        description: '',
        latencyMs: null,
        bytes: null,
        ok: false,
        updatedAt: null,
        records: null,
      });
    }
  });

  if (failures.length) throw new Error(`Falha ao consultar a Light — ${failures.join(' | ')}`);

  const state = (results[0] as PromiseFulfilledResult<{ data: LightState }>).value.data;
  const municipalities = (results[1] as PromiseFulfilledResult<{ data: LightMunicipality[] }>).value.data;
  const neighborhoods = (results[2] as PromiseFulfilledResult<{ data: LightNeighborhood[] }>).value.data;

  if (!state || typeof state !== 'object' || typeof state.totalOcorrencias !== 'number') {
    throw new Error('Totalizador do estado em formato inesperado');
  }
  if (!Array.isArray(municipalities) || municipalities.length === 0) {
    throw new Error('Lista de municípios vazia ou inválida');
  }
  if (!Array.isArray(neighborhoods) || neighborhoods.length === 0) {
    throw new Error('Lista de bairros vazia ou inválida');
  }

  const updatedAt = parseLightDate(state.atualizadoEm);
  for (const source of sources) {
    if (source.key !== 'state') source.updatedAt = updatedAt;
    source.description = source.key === 'state'
      ? 'Visão agregada da concessão no estado do Rio de Janeiro.'
      : source.key === 'municipalities'
        ? 'Totais e ocorrências detalhadas por município.'
        : 'Totais e ocorrências por bairro.';
  }

  return { state, municipalities, neighborhoods, sources };
}
