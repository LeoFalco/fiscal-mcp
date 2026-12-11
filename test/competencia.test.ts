import { describe, expect, test } from 'vitest';
import { parseCompetencia } from '../src/competencia.js';
import { nomeDoPdf } from '../src/nfse/servico.js';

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

test('nomeDoPdf preenche o modelo', () => {
  const dados = { numero: '15', cliente: 'acme', competencia: { mes: 3, ano: 2027 } };
  expect(nomeDoPdf('NFS-e {numero} {cliente} {AAAA}-{MM}.pdf', dados)).toBe(
    'NFS-e 15 acme 2027-03.pdf',
  );
  expect(nomeDoPdf('NF x {cliente} {Mmm}.{AAAA}.pdf', dados)).toBe('NF x acme Mar.2027.pdf');
});
