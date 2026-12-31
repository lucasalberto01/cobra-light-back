import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THRESHOLDS,
  IMPACT_LEVELS,
  IMPACT_META,
  impactFor,
  validateThresholds,
  type ImpactThresholds,
} from '../shared/impact';

describe('classificação de impacto', () => {
  it('clássifica os limites padrão sem sobreposição', () => {
    expect(impactFor(-10)).toBe('normal');
    expect(impactFor(0)).toBe('normal');
    expect(impactFor(1)).toBe('attention');
    expect(impactFor(24)).toBe('attention');
    expect(impactFor(25)).toBe('high');
    expect(impactFor(99)).toBe('high');
    expect(impactFor(100)).toBe('critical');
    expect(impactFor(499)).toBe('critical');
    expect(impactFor(500)).toBe('extreme');
    expect(impactFor(50_000)).toBe('extreme');
  });

  it('respeita limites personalizados', () => {
    const custom: ImpactThresholds = { attention: 2, high: 5, critical: 10, extreme: 20 };
    expect(impactFor(1, custom)).toBe('normal');
    expect(impactFor(2, custom)).toBe('attention');
    expect(impactFor(4, custom)).toBe('attention');
    expect(impactFor(5, custom)).toBe('high');
    expect(impactFor(9, custom)).toBe('high');
    expect(impactFor(10, custom)).toBe('critical');
    expect(impactFor(19, custom)).toBe('critical');
    expect(impactFor(20, custom)).toBe('extreme');
  });

  it('trata valores inválidos como zero', () => {
    expect(impactFor(Number.NaN)).toBe('normal');
    expect(impactFor(undefined as unknown as number)).toBe('normal');
  });

  it('aceita apenas limites crescentes e não negativos', () => {
    expect(validateThresholds({ attention: 1, high: 25, critical: 100, extreme: 500 })).toEqual(DEFAULT_THRESHOLDS);
    expect(validateThresholds({ attention: 0, high: 0, critical: 0, extreme: 0 })).toEqual({ attention: 0, high: 0, critical: 0, extreme: 0 });
    // limites iguais são permitidos (faixas vazias)
    expect(validateThresholds({ attention: 10, high: 10, critical: 10, extreme: 10 })).toEqual({ attention: 10, high: 10, critical: 10, extreme: 10 });
    // fora de ordem
    expect(validateThresholds({ attention: 30, high: 25, critical: 100, extreme: 500 })).toBeNull();
    expect(validateThresholds({ attention: 1, high: 120, critical: 100, extreme: 500 })).toBeNull();
    expect(validateThresholds({ attention: 1, high: 25, critical: 600, extreme: 500 })).toBeNull();
    // negativos, não numéricos e formato errado
    expect(validateThresholds({ attention: -1, high: 25, critical: 100, extreme: 500 })).toBeNull();
    expect(validateThresholds({ attention: 'abc', high: 25, critical: 100, extreme: 500 })).toBeNull();
    expect(validateThresholds({ attention: 1, high: 25, critical: 100 })).toBeNull();
    expect(validateThresholds(null)).toBeNull();
    expect(validateThresholds('1,25,100,500')).toBeNull();
  });

  it('define metadados para todos os níveis', () => {
    expect(IMPACT_LEVELS).toEqual(['normal', 'attention', 'high', 'critical', 'extreme']);
    for (const level of IMPACT_LEVELS) {
      expect(IMPACT_META[level].label.length).toBeGreaterThan(0);
      expect(IMPACT_META[level].color).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });
});
