import { describe, expect, test } from 'vitest';
import { nomeDoPdf, parseCompetencia } from '../src/competencia.js';

const hoje = new Date('2026-12-10T12:00:00-03:00');

describe('parseCompetencia', () => {
  test('aceita MM/AAAA', () => {
    expect(parseCompetencia('11/2026', hoje)).toEqual({ mes: 11, ano: 2026 });
    expect(parseCompetencia('12/2026', hoje)).toEqual({ mes: 12, ano: 2026 });
  });

  test.each(['13/2026', '1/2026', '2026-12', '', '00/2026'])('recusa %s', (texto) => {
    expect(() => parseCompetencia(texto, hoje)).toThrow('Competência inválida');
  });

  test('recusa mês futuro', () => {
    expect(() => parseCompetencia('01/2027', hoje)).toThrow('Competência futura');
  });
});

test('nomeDoPdf', () => {
  expect(nomeDoPdf({ mes: 12, ano: 2026 })).toBe('NFS-e Dez.2026.pdf');
  expect(nomeDoPdf({ mes: 3, ano: 2027 })).toBe('NFS-e Mar.2027.pdf');
});
