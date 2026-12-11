import { expect, test } from 'vitest';
import { lerBrasilApi } from '../src/cnpj.js';

test('lerBrasilApi tira município, anexo pelo CNAE e início só de empresa com menos de 1 ano', () => {
  const agora = new Date('2026-12-10T15:00:00-03:00');
  const ti = lerBrasilApi(
    {
      razao_social: 'X LTDA',
      codigo_municipio_ibge: 3517505,
      cnae_fiscal: 6201501,
      opcao_pelo_simples: true,
      data_inicio_atividade: '2026-03-15',
    },
    agora,
  );
  expect(ti).toEqual({
    razaoSocial: 'X LTDA',
    codMunicipio: '3517505',
    optanteSimples: true,
    cnae: '6201501',
    inicioAtividade: '2026-03',
    anexo: 'V',
  });
  const antiga = lerBrasilApi({ cnae_fiscal: 4711302, data_inicio_atividade: '2021-06-01' }, agora);
  expect(antiga.anexo).toBeUndefined();
  expect(antiga.inicioAtividade).toBeUndefined();
  expect(lerBrasilApi({ cnae_fiscal: 9511800 }, agora).anexo).toBe('III');
});
