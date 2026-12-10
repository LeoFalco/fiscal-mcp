import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { carregarConfig } from '../src/config.js';

function arquivo(conteudo: unknown): string {
  const caminho = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'config.json');
  writeFileSync(caminho, JSON.stringify(conteudo));
  return caminho;
}

const minimo = {
  certificadoPfx: '/tmp/cert.pfx',
  pastaSaida: '/tmp/notas',
  ambiente: 'producao-restrita',
};

test('completa os padrões das restrições globais', () => {
  const cfg = carregarConfig(arquivo(minimo));
  expect(cfg.tomador.cnpj).toBe('99888777000100');
  expect(cfg.servico.cNBS).toBe('115025000');
  expect(cfg.servico.cTribNac).toBe('010101');
  expect(cfg.servico.descricao).toBe('PRESTAÇÃO DE SERVIÇOS');
  expect(cfg.emitente.cnpj).toBe('11222333000181');
  expect(cfg.emitente.codMunicipio).toBe('3550308');
  expect(cfg.valorPadrao).toBe(5000);
  expect(cfg.percentualTributosSN).toBe(6);
  expect(cfg.ambiente).toBe('producao-restrita');
});

test('exige ambiente', () => {
  const { ambiente: _, ...semAmbiente } = minimo;
  expect(() => carregarConfig(arquivo(semAmbiente))).toThrow(/ambiente/);
});

test('arquivo ausente explica onde criar', () => {
  expect(() => carregarConfig('/nao/existe/config.json')).toThrow('/nao/existe/config.json');
});
