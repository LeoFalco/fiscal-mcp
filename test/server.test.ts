import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NfseClientFake } from 'open-nfse/testing';
import { beforeEach, expect, test } from 'vitest';
import type { Config } from '../src/config.js';
import { criarRegistro, criarRetryStoreEmArquivo } from '../src/estado.js';
import { criarServicoNfse } from '../src/nfse/servico.js';
import { criarServidor } from '../src/server.js';

let cliente: Client;
let fake: NfseClientFake<'nt004'>;

beforeEach(async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'srv-'));
  const cfg: Config = {
    emitente: { cnpj: '11222333000181', codMunicipio: '3550308' },
    tomador: { cnpj: '99888777000100', nome: 'ACME LTDA' },
    servico: { cTribNac: '010101', cNBS: '115025000', descricao: 'PRESTAÇÃO DE SERVIÇOS' },
    valorPadrao: 5000,
    percentualTributosSN: 6,
    certificadoPfx: '/dev/null',
    pastaSaida: join(pasta, 'saida'),
    pastaEstado: join(pasta, 'estado'),
    ambiente: 'producao-restrita',
  };
  fake = new NfseClientFake({ layout: 'nt004' });
  const agora = () => new Date('2026-12-10T15:00:00-03:00');
  const servico = criarServicoNfse({
    cliente: fake,
    config: cfg,
    registro: criarRegistro(cfg.pastaEstado),
    retryStore: criarRetryStoreEmArquivo(cfg.pastaEstado),
    agora,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await criarServidor(servico, agora).connect(a);
  cliente = new Client({ name: 'teste', version: '1' });
  await cliente.connect(b);
});

async function texto(nome: string, args: Record<string, unknown>) {
  const r = await cliente.callTool({ name: nome, arguments: args });
  const conteudo = r.content as { type: string; text: string }[];
  return { erro: r.isError === true, texto: conteudo.map((c) => c.text).join('\n') };
}

test('lista só as duas ferramentas', async () => {
  const { tools } = await cliente.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(['emitir_nfse', 'listar_nfse_do_mes']);
});

test('sem confirmar mostra a prévia e não emite', async () => {
  const r = await texto('emitir_nfse', {});
  expect(r.erro).toBe(false);
  expect(r.texto).toContain('5.000,00');
  expect(r.texto).toContain('99888777000100');
  expect(r.texto).toContain('confirmar: true');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('com confirmar emite e devolve chave e PDF', async () => {
  const r = await texto('emitir_nfse', { confirmar: true });
  expect(r.erro).toBe(false);
  expect(r.texto).toContain(fake.emittedChaves[0] ?? 'sem chave');
  expect(r.texto).toContain('NFS-e Dez.2026.pdf');
});

test('competência inválida vira erro de ferramenta', async () => {
  const r = await texto('emitir_nfse', { competencia: '13/2026' });
  expect(r.erro).toBe(true);
  expect(r.texto).toContain('Competência inválida');
  expect(r.texto).not.toContain('at ');
});

test('listar depois de emitir', async () => {
  await texto('emitir_nfse', { confirmar: true });
  const r = await texto('listar_nfse_do_mes', { competencia: '12/2026' });
  expect(r.texto).toContain('1 nota');
  expect(r.texto).toContain('5.000,00');
});
