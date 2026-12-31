import { describe, expect, it } from 'vitest';
import type { GeoIndex } from '../server/geo-index';
import type { LightBundle, LightMunicipality, LightNeighborhood, LightOccurrence, LightState } from '../server/light';
import { parseLightDate } from '../server/light';
import { buildNormalizedSnapshot, regionDisplayName } from '../server/transform';

const occ = (over: Partial<LightOccurrence> & { numeroOcorrencia: string }): LightOccurrence => ({
  tipoOcorrencia: 'NAO PROGRAMADA',
  situacaoOcorrencia: 'EM PREPARACAO',
  qtdConsumidorAtingido: 1,
  dataHoraReclamacao: null,
  duracao: null,
  chi: 0,
  status: 'Normal',
  totalEquipes: 0,
  equipes: [],
  ...over,
});

const mun = (over: Partial<LightMunicipality> & { municipio: string }): LightMunicipality => ({
  totalOcorrencias: 0,
  totalConsumidoresAtingidos: 0,
  totalClientesMunicipio: 1000,
  percentualComEnergia: 100,
  totalChi: 0,
  tempoIndisponibilidadeHoras: 0,
  totalEquipes: 0,
  status: 'Normal',
  atualizadoEm: '31/12/2026 14:13:00',
  ocorrencias: [],
  ...over,
});

const nei = (over: Partial<LightNeighborhood> & { municipio: string; bairro: string }): LightNeighborhood => ({
  totalOcorrencias: 0,
  clientesSemEnergia: 0,
  totalClientes: 1000,
  percentualImpactados: 0,
  percentualClientesComEnergia: 100,
  totalChi: 0,
  tempoIndisponibilidadeHoras: 0,
  status: 'Normal',
  atualizadoEm: '31/12/2026 14:13:00',
  ocorrencias: [],
  ...over,
});

const GEO: GeoIndex = {
  keys: new Set([
    'RIO DE JANEIRO|COPACABANA',
    'RIO DE JANEIRO|BRAS DE PINA',
    'RIO DE JANEIRO|FREGUESIA',
    'RIO DE JANEIRO|CENTRO',
    'NITEROI|CENTRO',
  ]),
  polygons: 5,
  municipalities: 2,
  featureCount: 5,
  generatedAt: '2026-12-31T17:00:00.000Z',
  path: 'memória',
  exists: true,
};

const STATE: LightState = {
  estado: 'RJ',
  totalConsumidoresAtingidos: 100,
  totalClientesConcessao: 10_000,
  percentualComEnergia: 99,
  totalEquipes: 5,
  totalOcorrencias: 4,
  totalChi: 100.5,
  tempoIndisponibilidadeHoras: 24,
  status: 'Normal',
  atualizadoEm: '31/12/2026 14:13:55',
};

function makeBundle(): LightBundle {
  const municipalities: LightMunicipality[] = [
    mun({
      municipio: 'RIO DE JANEIRO',
      totalOcorrencias: 2,
      totalConsumidoresAtingidos: 80,
      totalClientesMunicipio: 9000,
      percentualComEnergia: 99.2,
      totalChi: 80,
      tempoIndisponibilidadeHoras: 12,
      totalEquipes: 4,
      ocorrencias: [
        occ({
          numeroOcorrencia: '1001',
          bairro: 'COPACABANA',
          situacaoOcorrencia: 'EM PREPARACAO',
          qtdConsumidorAtingido: 30,
          dataHoraReclamacao: '2026-12-31T13:00:00-03:00',
          duracao: 1.5,
          chi: 30,
          totalEquipes: 2,
          equipes: ['T1', 'T2'],
        }),
        // mesmo número de uma ocorrência de outro município: precisa ser ignorado no dedupe
        occ({ numeroOcorrencia: '1002', bairro: 'GÁVEA', qtdConsumidorAtingido: 20, equipes: ['T9'] }),
      ],
    }),
    mun({
      municipio: 'Niterói',
      totalOcorrencias: 1,
      totalConsumidoresAtingidos: 20,
      totalClientesMunicipio: 1000,
      percentualComEnergia: 98,
      totalChi: 20.5,
      tempoIndisponibilidadeHoras: 12,
      totalEquipes: 1,
      atualizadoEm: '31/12/2026 14:12:00',
      ocorrencias: [
        occ({ numeroOcorrencia: '1003', bairro: 'CENTRO', situacaoOcorrencia: 'EM EXECUCAO', qtdConsumidorAtingido: 20, duracao: 2, chi: 20.5, totalEquipes: 1, equipes: ['T3'] }),
        // duplicada da lista do Rio: não pode sobrescrever a primeira
        occ({ numeroOcorrencia: '1001', bairro: 'CENTRO', qtdConsumidorAtingido: 999 }),
      ],
    }),
  ];

  const neighborhoods: LightNeighborhood[] = [
    nei({
      municipio: 'RIO DE JANEIRO',
      bairro: 'COPACABANA',
      totalOcorrencias: 2,
      clientesSemEnergia: 40,
      totalClientes: 9000,
      percentualImpactados: 0.0001, // valor enganoso da API (base municipal); não deve ser usado
      percentualClientesComEnergia: 99.2,
      totalChi: 40,
      tempoIndisponibilidadeHoras: 12,
      atualizadoEm: '31/12/2026 14:14:00',
      ocorrencias: [
        // não existe na lista por município: deve entrar pelo fallback dos bairros
        occ({ numeroOcorrencia: '1010', qtdConsumidorAtingido: 7, duracao: 1.2, chi: 10.5, equipes: ['T9'] }),
        occ({ numeroOcorrencia: '1001', bairro: 'COPACABANA', qtdConsumidorAtingido: 9999 }),
      ],
    }),
    nei({ municipio: 'RIO DE JANEIRO', bairro: 'BRAZ DE PINA', totalOcorrencias: 1, clientesSemEnergia: 3, totalClientes: 9000, totalChi: 3, ocorrencias: [] }),
    nei({ municipio: 'RIO DE JANEIRO', bairro: 'FREGUESIA IG', totalOcorrencias: 1, clientesSemEnergia: 4, totalClientes: 9000, totalChi: 4 }),
    // duas grafias que colidem na mesma chave de região após normalização
    nei({ municipio: 'RIO DE JANEIRO', bairro: 'CENTRO(RJ)', totalOcorrencias: 1, clientesSemEnergia: 2, totalClientes: 9000, totalChi: 2 }),
    nei({ municipio: 'RIO DE JANEIRO', bairro: 'CENTRO', totalOcorrencias: 1, clientesSemEnergia: 3, totalClientes: 9000, totalChi: 3 }),
    // existe na API, mas não no GeoJSON normalizado
    nei({ municipio: 'MESQUITA', bairro: 'ALTO URUGUAI', totalOcorrencias: 1, clientesSemEnergia: 5, totalClientes: 5000, totalChi: 5 }),
    nei({ municipio: 'Niterói', bairro: 'CENTRO', totalOcorrencias: 1, clientesSemEnergia: 20, totalClientes: 1000, totalChi: 20.5, atualizadoEm: '31/12/2026 14:13:30' }),
  ];

  return {
    state: STATE,
    municipalities,
    neighborhoods,
    sources: [],
  };
}

describe('transformação dos dados da Light em snapshot normalizado', () => {
  const snapshot = buildNormalizedSnapshot(makeBundle(), GEO, '2026-12-31T17:20:00.000Z');

  it('converte o totalizador e as datas da fonte (horário de Brasília → UTC)', () => {
    expect(snapshot.collectedAt).toBe('2026-12-31T17:20:00.000Z');
    expect(snapshot.stateUpdatedAt).toBe('2026-12-31T17:13:55.000Z');
    expect(snapshot.sourceUpdatedAt).toBe('2026-12-31T17:13:55.000Z');
    expect(snapshot.customersAffected).toBe(100);
    expect(snapshot.customersTotal).toBe(10_000);
    expect(snapshot.pctWithPower).toBe(99);
    expect(snapshot.occurrencesCount).toBe(4);
    expect(snapshot.teamsCount).toBe(5);
    expect(snapshot.chi).toBe(100.5);
    expect(parseLightDate('31/12/2026 14:13:55')).toBe('2026-12-31T17:13:55.000Z');
    expect(parseLightDate('2026-12-31T13:00:00-03:00')).toBe('2026-12-31T16:00:00.000Z');
    expect(parseLightDate('inválida')).toBeNull();
    expect(parseLightDate(null)).toBeNull();
  });

  it('usa a lista por município como fonte principal, faz dedupe e complementa com bairros', () => {
    expect(snapshot.occurrences).toHaveLength(4);
    const numbers = snapshot.occurrences.map((o) => o.number).sort();
    expect(numbers).toEqual(['1001', '1002', '1003', '1010']);

    const first = snapshot.occurrences.find((o) => o.number === '1001')!;
    // prevalece a primeira ocorrência (Rio, 30 clientes), não a duplicata de Niterói (999)
    expect(first.municipality).toBe('RIO DE JANEIRO');
    expect(first.neighborhood).toBe('COPACABANA');
    expect(first.neighborhoodKey).toBe('RIO DE JANEIRO|COPACABANA');
    expect(first.affected).toBe(30);
    expect(first.teams).toEqual(['T1', 'T2']);
    expect(first.teamsCount).toBe(2);
    expect(first.reportedAt).toBe('2026-12-31T16:00:00.000Z');
    expect(first.durationHours).toBe(1.5);

    // 1010 só existe na lista de bairros; o bairro vem do contexto quando ausente
    const fallback = snapshot.occurrences.find((o) => o.number === '1010')!;
    expect(fallback.municipality).toBe('RIO DE JANEIRO');
    expect(fallback.neighborhood).toBe('COPACABANA');
    expect(fallback.affected).toBe(7);
    expect(fallback.teams).toEqual(['T9']);
    expect(fallback.teamsCount).toBe(1);
    expect(fallback.durationHours).toBe(1.2);

    // 1002 tem bairro GÁVEA na API, mas não há linha de bairro correspondente
    const gavea = snapshot.occurrences.find((o) => o.number === '1002')!;
    expect(gavea.neighborhoodKey).toBe('RIO DE JANEIRO|GAVEA');
  });

  it('normaliza municípios e calcula o percentual impactado local', () => {
    expect(snapshot.municipalities).toHaveLength(2);
    expect(snapshot.municipalitiesUpdatedAt).toBe('2026-12-31T17:13:00.000Z');
    const rio = snapshot.municipalities.find((m) => m.key === 'RIO DE JANEIRO')!;
    expect(rio.name).toBe('RIO DE JANEIRO');
    expect(rio.affected).toBe(80);
    expect(rio.occurrences).toBe(2);
    expect(rio.teams).toBe(4);
    expect(rio.clients).toBe(9000);
    expect(rio.pctImpacted).toBeCloseTo((80 / 9000) * 100, 6);
    expect(rio.pctWithPower).toBeCloseTo(100 - (80 / 9000) * 100, 6);
    // o percentual com energia é recalculado com os totais do município
    const niteroi = snapshot.municipalities.find((m) => m.key === 'NITEROI')!;
    expect(niteroi.name).toBe('Niterói');
    expect(niteroi.pctImpacted).toBeCloseTo(2, 6);
    expect(niteroi.pctWithPower).toBeCloseTo(98, 6);
    expect(regionDisplayName(rio, 'municipality')).toBe('Rio de Janeiro');
  });

  it('resolve aliases, agrega grafias colidentes e marca bairros sem polígono', () => {
    expect(snapshot.neighborhoodsUpdatedAt).toBe('2026-12-31T17:14:00.000Z');
    const byKey = new Map(snapshot.neighborhoods.map((n) => [n.key, n]));
    expect(byKey.size).toBe(6);

    const copa = byKey.get('RIO DE JANEIRO|COPACABANA')!;
    expect(copa.name).toBe('COPACABANA');
    expect(copa.municipality).toBe('RIO DE JANEIRO');
    expect(copa.clients).toBe(9000);
    expect(copa.affected).toBe(40);
    expect(copa.pctImpacted).toBeCloseTo((40 / 9000) * 100, 6); // não usa percentualImpactados da API
    expect(copa.matched).toBe(true);
    expect(copa.geoKey).toBe('RIO DE JANEIRO|COPACABANA');
    // equipes derivadas das ocorrências: 1001 (2) + 1010 (1) = 3
    expect(copa.teams).toBe(3);
    expect(copa.sourceUpdatedAt).toBe('2026-12-31T17:14:00.000Z');

    const braz = byKey.get('RIO DE JANEIRO|BRAZ DE PINA')!;
    expect(braz.geoKey).toBe('RIO DE JANEIRO|BRAS DE PINA');
    expect(braz.matched).toBe(true);
    expect(braz.teams).toBe(0);

    const freguesia = byKey.get('RIO DE JANEIRO|FREGUESIA IG')!;
    expect(freguesia.geoKey).toBe('RIO DE JANEIRO|FREGUESIA');
    expect(freguesia.matched).toBe(true);

    // CENTRO(RJ) e CENTRO colidem em RIO DE JANEIRO|CENTRO e são somados
    const centro = byKey.get('RIO DE JANEIRO|CENTRO')!;
    expect(centro.occurrences).toBe(2);
    expect(centro.affected).toBe(5);
    expect(centro.chi).toBe(5);
    expect(centro.geoKey).toBe('RIO DE JANEIRO|CENTRO');

    const alto = byKey.get('MESQUITA|ALTO URUGUAI')!;
    expect(alto.matched).toBe(false);
    expect(alto.geoKey).toBeNull();
    expect(alto.affected).toBe(5);

    const niteroiCentro = byKey.get('NITEROI|CENTRO')!;
    expect(niteroiCentro.municipality).toBe('Niterói');
    expect(niteroiCentro.matched).toBe(true);
    expect(niteroiCentro.geoKey).toBe('NITEROI|CENTRO');
    expect(niteroiCentro.teams).toBe(1);
    expect(niteroiCentro.pctImpacted).toBeCloseTo(2, 6);
    expect(regionDisplayName(niteroiCentro, 'neighborhood')).toBe('Centro · Niterói');
  });

  it('registra métricas de consistência entre as fontes', () => {
    expect(snapshot.consistency).toEqual({
      stateOccurrences: 4,
      municipalityOccurrences: 4,
      normalizedOccurrences: 4,
      neighborhoodTotals: 8,
      affectedFromNeighborhoods: 77,
    });
  });
});
