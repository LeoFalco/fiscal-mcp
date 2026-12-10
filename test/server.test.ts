import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { NfseClientFake } from 'open-nfse/testing';
import { beforeEach, expect, test } from 'vitest';
import type { Config } from '../src/config.js';
import { criarRegistro, criarRetryStoreEmArquivo } from '../src/estado.js';
import { criarServicoNfse } from '../src/nfse/servico.js';
import { criarServidor } from '../src/server.js';

let cliente: Client;
let fake: NfseClientFake<'nt009'>;
let resposta: 'accept' | 'decline' | 'cancel';
let perguntas: string[];

/** Cliente MCP que responde à pergunta de confirmação; sem resposta, não declara o recurso. */
function clienteMcp(responde = true): Client {
  const c = new Client(
    { name: 'teste', version: '1' },
    { capabilities: responde ? { elicitation: {} } : {} },
  );
  if (responde) {
    c.setRequestHandler(ElicitRequestSchema, async (req) => {
      perguntas.push(req.params.message);
      return { action: resposta };
    });
  }
  return c;
}

beforeEach(async () => {
  resposta = 'accept';
  perguntas = [];
  const pasta = mkdtempSync(join(tmpdir(), 'srv-'));
  const cfg: Config = {
    emitente: { cnpj: '11222333000181', codMunicipio: '3550308' },
    servico: { cTribNac: '010101', cNBS: '115025000', descricao: 'PRESTAÇÃO DE SERVIÇOS' },
    percentualTributosSN: 6,
    certificado: '/dev/null',
    clientes: { acme: { cnpj: '99888777000100', nome: 'ACME LTDA', valorPadrao: 5000 } },
    nomePdf: 'NFS-e {numero} {cliente} {AAAA}-{MM}.pdf',
    pastaSaida: join(pasta, 'saida'),
    pastaEstado: join(pasta, 'estado'),
    ambiente: 'producao-restrita',
  };
  fake = new NfseClientFake({ layout: 'nt009' });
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
  cliente = clienteMcp();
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
  expect(r.texto).toMatch(/NFS-e \d+ acme 2026-12\.pdf/);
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

test('nota emitida sem PDF mostra o aviso', async () => {
  const { writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const bloqueio = join(mkdtempSync(join(tmpdir(), 'blq-')), 'arquivo');
  writeFileSync(bloqueio, 'x');
  const servico = {
    previa: async () => ({
      ambiente: 'producao' as const,
      competencia: { mes: 12, ano: 2026 },
      cliente: 'acme',
      tomador: { cnpj: '99888777000100', nome: 'ACME LTDA' },
      valor: 5000,
      servico: '010101',
      existentes: [],
    }),
    listar: async () => ({ notas: [], total: 0 }),
    emitir: async () => ({
      status: 'emitida' as const,
      chaveAcesso: 'CHAVE1',
      pdfPath: null,
      aviso: 'A nota foi autorizada, mas não consegui gravar o XML ou o PDF: EACCES',
    }),
    nomeDoTomador: (cnpj: string | null) => cnpj ?? '',
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await criarServidor(servico, () => new Date('2026-12-10T15:00:00-03:00')).connect(a);
  const c = clienteMcp();
  await c.connect(b);
  const r = await c.callTool({ name: 'emitir_nfse', arguments: { confirmar: true } });
  const t = (r.content as { text: string }[]).map((x) => x.text).join('\n');
  expect(t).toContain('CHAVE1');
  expect(t).toContain('não consegui gravar');
  expect(bloqueio).toBeTruthy();
});

test('erro de cliente lista os apelidos', async () => {
  const r = await texto('emitir_nfse', { cliente: 'zeta' });
  expect(r.erro).toBe(true);
  expect(r.texto).toContain('Clientes: acme.');
});

test('listar mostra o apelido do cliente', async () => {
  await texto('emitir_nfse', { confirmar: true });
  const r = await texto('listar_nfse_do_mes', { competencia: '12/2026' });
  expect(r.texto).toContain('acme (99888777000100)');
});

test('emitir pergunta ao usuário com o resumo e o ambiente antes de transmitir', async () => {
  const r = await texto('emitir_nfse', { confirmar: true });
  expect(r.erro).toBe(false);
  expect(perguntas).toHaveLength(1);
  // O Claude Code mostra só as primeiras linhas: valor, cliente e ambiente precisam estar nelas.
  const [primeira, segunda, terceira] = perguntas[0]?.split('\n') ?? [];
  expect(primeira).toBe('Emitir NFS-e de R$ 5.000,00 para acme em 12/2026?');
  expect(segunda).toBe('Ambiente: Produção restrita (teste, sem validade)');
  expect(terceira).toBe('Tomador: ACME LTDA (99888777000100)');
  for (const trecho of [
    'Produção restrita',
    '12/2026',
    'ACME LTDA',
    '99888777000100',
    '5.000,00',
  ]) {
    expect(perguntas[0]).toContain(trecho);
  }
  expect(fake.emittedChaves).toHaveLength(1);
});

test('usuário recusando a pergunta não emite', async () => {
  resposta = 'decline';
  const r = await texto('emitir_nfse', { confirmar: true });
  expect(r.texto).toContain('cancelada');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('cliente sem suporte à pergunta não emite', async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const servico = {
    previa: async () => {
      throw new Error('não deveria chegar aqui');
    },
    listar: async () => ({ notas: [], total: 0 }),
    emitir: async () => {
      throw new Error('emitiu sem confirmação');
    },
    nomeDoTomador: (cnpj: string | null) => cnpj ?? '',
  };
  await criarServidor(servico).connect(a);
  const c = clienteMcp(false);
  await c.connect(b);
  const r = await c.callTool({ name: 'emitir_nfse', arguments: { confirmar: true } });
  const t = (r.content as { text: string }[]).map((x) => x.text).join('\n');
  expect(r.isError).toBe(true);
  expect(t).toContain('confirmação');
  expect(t).not.toContain('emitiu');
});

test('a prévia mostra o ambiente', async () => {
  const r = await texto('emitir_nfse', {});
  expect(r.texto).toContain('Ambiente: Produção restrita');
});
