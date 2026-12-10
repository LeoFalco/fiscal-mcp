import { expect, test } from 'vitest';
import { calcularDas, type PerfilSimples } from '../src/simples.js';

const nov = { mes: 11, ano: 2026 };
const doze = (v: number) => Array.from({ length: 12 }, () => v);
const iii: PerfilSimples = { anexo: 'III', folhaMensal: 0 };

test('primeira faixa usa a alíquota nominal', () => {
  const r = calcularDas({
    pa: nov,
    receitaMes: 10_000,
    receitasAnteriores: doze(10_000),
    perfil: iii,
  });
  expect(r.rbt12).toBe(120_000);
  expect(r.aliquotaEfetiva).toBe(0.06);
  expect(r.valor).toBe(600);
  // 20/12/2026 é domingo: vence na segunda.
  expect(r.vencimento).toEqual(new Date(2026, 11, 21));
});

test('segunda faixa do Anexo III desconta a parcela a deduzir', () => {
  const r = calcularDas({
    pa: nov,
    receitaMes: 25_000,
    receitasAnteriores: doze(25_000),
    perfil: iii,
  });
  // (300.000 × 11,2% − 9.360) / 300.000 = 8,08%
  expect(r.aliquotaEfetiva).toBeCloseTo(0.0808, 10);
  expect(r.valor).toBe(2020);
});

test('as faixas emendam sem salto na fronteira', () => {
  for (const anexo of ['III', 'V'] as const) {
    // Em 3,6 milhões há salto na própria lei: na 6ª faixa o ISS sai do DAS (sublimite).
    for (const teto of [180_000, 360_000, 720_000, 1_800_000]) {
      const em = (rbt: number) =>
        calcularDas({
          pa: nov,
          receitaMes: 1,
          receitasAnteriores: [rbt, ...doze(0).slice(1)],
          perfil: { anexo, folhaMensal: 0 },
        }).aliquotaEfetiva;
      expect(em(teto + 0.01)).toBeCloseTo(em(teto), 6);
    }
  }
});

test('fator R de 28% leva o Anexo V para o III', () => {
  const base = { pa: nov, receitaMes: 10_000, receitasAnteriores: doze(10_000) };
  const abaixo = calcularDas({ ...base, perfil: { anexo: 'V', folhaMensal: 2_799 } });
  expect(abaixo.anexo).toBe('V');
  expect(abaixo.aliquotaEfetiva).toBe(0.155);
  const acima = calcularDas({ ...base, perfil: { anexo: 'V', folhaMensal: 2_800 } });
  expect(acima.anexo).toBe('III');
  expect(acima.fatorR).toBeCloseTo(0.28, 10);
  expect(acima.aliquotaEfetiva).toBe(0.06);
});

test('primeiro ano: RBT12 proporcional; primeiro mês: receita do mês × 12', () => {
  const perfil = { ...iii, inicioAtividade: { mes: 8, ano: 2026 } };
  const tres = calcularDas({
    pa: nov,
    receitaMes: 0,
    receitasAnteriores: [...doze(0).slice(3), 10_000, 20_000, 30_000],
    perfil,
  });
  expect(tres.rbt12).toBe(240_000);
  const primeiro = calcularDas({
    pa: { mes: 8, ano: 2026 },
    receitaMes: 16_000,
    receitasAnteriores: doze(0),
    perfil,
  });
  expect(primeiro.rbt12).toBe(192_000);
  expect(() =>
    calcularDas({ pa: { mes: 7, ano: 2026 }, receitaMes: 1, receitasAnteriores: doze(0), perfil }),
  ).toThrow('anterior ao início');
});

test('acima do teto recusa', () => {
  expect(() =>
    calcularDas({ pa: nov, receitaMes: 1, receitasAnteriores: doze(500_000), perfil: iii }),
  ).toThrow('teto do Simples');
});
