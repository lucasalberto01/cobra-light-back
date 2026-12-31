import { describe, expect, it } from 'vitest';
import {
  baseNeighborhood,
  geoKey,
  neighborhoodKey,
  normalizeMunicipality,
  normalizeNeighborhood,
  normalizeText,
  occurrenceTypeLabel,
  prettyName,
  resolveGeoKey,
  situationKey,
  situationLabel,
} from '../shared/normalize';

describe('normalização de nomes da Light', () => {
  it('remove acentos, normaliza espaços e expande abreviações', () => {
    expect(normalizeText('  São João (RJ) ')).toBe('SAO JOAO (RJ)');
    expect(normalizeText('Eng Rocha Freire')).toBe('ENGENHEIRO ROCHA FREIRE');
    expect(normalizeText('PQ   São  Jorge')).toBe('PARQUE SAO JORGE');
    expect(normalizeText(null)).toBe('');
  });

  it('normaliza município sem sufixos e pontuação final', () => {
    expect(normalizeMunicipality('São João de Meriti')).toBe('SAO JOAO DE MERITI');
    expect(normalizeMunicipality('Nova Iguaçu')).toBe('NOVA IGUACU');
    expect(normalizeMunicipality('Rio de Janeiro.')).toBe('RIO DE JANEIRO');
  });

  it('remove sufixos entre parênteses e pontuação dos bairros', () => {
    expect(baseNeighborhood('CENTRO(RJ)')).toBe('CENTRO');
    expect(baseNeighborhood('BOTAFOGO.')).toBe('BOTAFOGO');
    expect(baseNeighborhood('FREGUESIA (JACAREPAGUA)')).toBe('FREGUESIA');
    expect(baseNeighborhood('LAGOINHA_')).toBe('LAGOINHA');
    expect(baseNeighborhood('JARDIM  VILA RICA')).toBe('JARDIM VILA RICA');
  });

  it('aplica apenas aliases conhecidos e preserva bairros sem correspondência', () => {
    expect(normalizeNeighborhood('Rio de Janeiro', 'Braz de Pina')).toBe('BRAS DE PINA');
    expect(normalizeNeighborhood('Rio de Janeiro', 'Ricardo Albuquerque')).toBe('RICARDO DE ALBUQUERQUE');
    expect(normalizeNeighborhood('Duque de Caxias', 'Mantiqueira')).toBe('MANTIQUIRA');
    expect(normalizeNeighborhood('Duque de Caxias', 'Chac Rio Petropolis')).toBe('CHACARAS RIO PETROPOLIS');
    expect(normalizeNeighborhood('Mesquita', 'Presidente Juscelino')).toBe('PRES JUSCELINO');
    expect(normalizeNeighborhood('Nova Iguaçu', 'Da Luz')).toBe('BAIRRO DA LUZ');
    expect(normalizeNeighborhood('Rio de Janeiro', 'Freguesia IG')).toBe('FREGUESIA');
    expect(normalizeNeighborhood('Mesquita', 'Alto Uruguai')).toBe('ALTO URUGUAI');
    expect(normalizeNeighborhood('Rio de Janeiro', 'Chico City')).toBe('CHICO CITY');
  });

  it('separa identidade da região (sem alias) da chave do polígono (com alias)', () => {
    // "FREGUESIA" e "FREGUESIA IG" são regiões distintas na API, mas apontam para o mesmo polígono.
    expect(neighborhoodKey('Rio de Janeiro', 'Freguesia')).toBe('RIO DE JANEIRO|FREGUESIA');
    expect(neighborhoodKey('Rio de Janeiro', 'Freguesia IG')).toBe('RIO DE JANEIRO|FREGUESIA IG');
    expect(resolveGeoKey('Rio de Janeiro', 'Freguesia IG')).toBe('RIO DE JANEIRO|FREGUESIA');
    expect(neighborhoodKey('Nova Iguaçu', 'Da Luz')).toBe('NOVA IGUACU|DA LUZ');
    expect(resolveGeoKey('Nova Iguaçu', 'Da Luz')).toBe('NOVA IGUACU|BAIRRO DA LUZ');
    expect(geoKey('Nova Iguaçu', 'Bairro da Luz')).toBe('NOVA IGUACU|BAIRRO DA LUZ');
  });

  it('traduz enums da API para português legível', () => {
    expect(situationKey('EM EXECUCAO')).toBe('EM_EXECUCAO');
    expect(situationLabel('EM_PREPARACAO')).toBe('Em preparação');
    expect(situationLabel('EM DESLOCAMENTO')).toBe('Em deslocamento');
    expect(situationLabel('EM_EXECUCAO')).toBe('Em execução');
    expect(situationLabel('OUTRA_COISA')).toBe('Outra Coisa');
    expect(occurrenceTypeLabel('NAO PROGRAMADA')).toBe('Não programada');
    expect(occurrenceTypeLabel('PROGRAMADA')).toBe('Programada');
  });

  it('exibe nomes com acentos e sufixos de UF sem perder os códigos', () => {
    expect(prettyName('DUQUE DE CAXIAS')).toBe('Duque de Caxias');
    expect(prettyName('SAO JOAO DE MERITI')).toBe('São João de Meriti');
    expect(prettyName('NOVA IGUACU')).toBe('Nova Iguaçu');
    expect(prettyName('GAVEA')).toBe('Gávea');
    expect(prettyName('CHACARAS RIO PETROPOLIS')).toBe('Chácaras Rio Petrópolis');
    expect(prettyName('CENTRO(RJ)')).toBe('Centro (RJ)');
    expect(prettyName('CENTRO(DC)')).toBe('Centro (DC)');
    expect(prettyName('FREGUESIA (JACAREPAGUA)')).toBe('Freguesia (JACAREPAGUA)');
    expect(prettyName('BOTAFOGO')).toBe('Botafogo');
    expect(prettyName('')).toBe('—');
    expect(prettyName(null)).toBe('—');
  });
});
