import { describe, expect, it } from 'vitest';
import { ibsCbsDevido, inicioObrigatoriedadeIbsCbs, montarIbsCbs } from '../src/ibs-cbs.js';

describe('prazos de IBS/CBS no Simples Nacional', () => {
  it('serviço geral entra em janeiro de 2027', () => {
    expect(inicioObrigatoriedadeIbsCbs('010101')).toEqual({ mes: 1, ano: 2027 });
    expect(ibsCbsDevido('010101', { mes: 12, ano: 2026 })).toBe(false);
    expect(ibsCbsDevido('010101', { mes: 1, ano: 2027 })).toBe(true);
  });

  it.each(['010301', '010501', '010901', '160101'])(
    'subitem %s só entra em março de 2027',
    (cTribNac) => {
      expect(inicioObrigatoriedadeIbsCbs(cTribNac)).toEqual({ mes: 3, ano: 2027 });
      expect(ibsCbsDevido(cTribNac, { mes: 2, ano: 2027 })).toBe(false);
      expect(ibsCbsDevido(cTribNac, { mes: 3, ano: 2027 })).toBe(true);
    },
  );

  it('a virada acompanha o parâmetro, sem data fixa no código', () => {
    const prazos = { geral: { mes: 4, ano: 2027 }, marco: { mes: 6, ano: 2027 } };
    expect(ibsCbsDevido('010101', { mes: 3, ano: 2027 }, prazos)).toBe(false);
    expect(ibsCbsDevido('010501', { mes: 5, ano: 2027 }, prazos)).toBe(false);
    expect(ibsCbsDevido('010501', { mes: 6, ano: 2027 }, prazos)).toBe(true);
  });
});

describe('montarIbsCbs', () => {
  it('monta classificação e cIndOp', () => {
    expect(montarIbsCbs({ CST: '000', cClassTrib: '000001', cIndOp: '100301' })).toEqual({
      classificacao: { CST: '000', cClassTrib: '000001' },
      cIndOp: '100301',
    });
  });

  it('omite cIndOp quando não informado (CST 410)', () => {
    expect(montarIbsCbs({ CST: '410', cClassTrib: '410001' })).toEqual({
      classificacao: { CST: '410', cClassTrib: '410001' },
    });
  });
});
