import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { adicionarCliente, carregarConfig, resolverCliente } from '../src/config.js';

function arquivo(conteudo: unknown): string {
  const caminho = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'config.json');
  writeFileSync(caminho, JSON.stringify(conteudo));
  return caminho;
}

const servico = { cTribNac: '010101', cNBS: '115025000', descricao: 'PRESTAÇÃO DE SERVIÇOS' };

const minimo = {
  certificado: '/tmp/cert.p12',
  pastaSaida: '/tmp/notas',
  ambiente: 'producao-restrita',
  emitente: { cnpj: '11222333000181', codMunicipio: '3550308' },
  percentualTributosSN: 6,
  servico,
  clientes: {
    acme: { cnpj: '99888777000100', nome: 'ACME LTDA', valorPadrao: 5000 },
    beta: {
      cnpj: '11444777000161',
      nome: 'BETA LTDA',
      valorPadrao: 800,
      servico: { cTribNac: '010701', cNBS: '115013000', descricao: 'SUPORTE' },
    },
  },
};

afterEach(() => vi.unstubAllEnvs());

test('carrega vários clientes e o nome de PDF padrão', () => {
  const cfg = carregarConfig(arquivo(minimo));
  expect(Object.keys(cfg.clientes)).toEqual(['acme', 'beta']);
  expect(cfg.nomePdf).toBe('NFS-e {numero} {cliente} {AAAA}-{MM}.pdf');
});

test('config do formato antigo explica o formato novo', () => {
  const antigo = { certificadoPfx: '/tmp/cert.pfx', pastaSaida: '/tmp/n', ambiente: 'producao' };
  expect(() => carregarConfig(arquivo(antigo))).toThrow(/formato antigo.*clientes/s);
});

test('aceita clientes vazio e recusa CNPJ repetido', () => {
  expect(carregarConfig(arquivo({ ...minimo, clientes: {} })).clientes).toEqual({});
  const repetido = {
    ...minimo,
    clientes: { ...minimo.clientes, gama: { ...minimo.clientes.acme, nome: 'OUTRO' } },
  };
  expect(() => carregarConfig(arquivo(repetido))).toThrow(/acme.*gama/);
});

test('exige emitente, serviço e percentual sem padrão', () => {
  const { emitente: _, ...semEmitente } = minimo;
  expect(() => carregarConfig(arquivo(semEmitente))).toThrow(/emitente/);
  const { servico: __, ...semServico } = minimo;
  expect(() => carregarConfig(arquivo(semServico))).toThrow(/servico/);
});

test('resolverCliente: único cliente dispensa o apelido; vários exigem', () => {
  const um = carregarConfig(arquivo({ ...minimo, clientes: { acme: minimo.clientes.acme } }));
  expect(resolverCliente(um).apelido).toBe('acme');
  const dois = carregarConfig(arquivo(minimo));
  expect(() => resolverCliente(dois)).toThrow('acme, beta');
  expect(() => resolverCliente(dois, 'zeta')).toThrow('acme, beta');
});

test('resolverCliente: apelido herdado de Object.prototype não resolve', () => {
  const cfg = carregarConfig(arquivo(minimo));
  expect(() => resolverCliente(cfg, 'constructor')).toThrow(
    'Cliente "constructor" não está no config.',
  );
  expect(() => resolverCliente(cfg, 'toString')).toThrow('não está no config');
});

test('resolverCliente: serviço do cliente vence o geral', () => {
  const cfg = carregarConfig(arquivo(minimo));
  expect(resolverCliente(cfg, 'acme').servico).toEqual(servico);
  expect(resolverCliente(cfg, 'beta').servico.cTribNac).toBe('010701');
});

test('FISCAL_MCP_CONFIG muda o caminho padrão', () => {
  vi.stubEnv('FISCAL_MCP_CONFIG', arquivo(minimo));
  expect(carregarConfig().emitente.cnpj).toBe('11222333000181');
});

test('arquivo ausente diz o caminho', () => {
  expect(() => carregarConfig('/nao/existe/config.json')).toThrow('/nao/existe/config.json');
});

test('produção restrita guarda estado e PDFs à parte da produção', () => {
  const base = { ...minimo, pastaEstado: '/tmp/estado' };
  const teste = carregarConfig(arquivo(base));
  expect(teste.pastaEstado).toBe(join('/tmp/estado', 'producao-restrita'));
  expect(teste.pastaSaida).toBe(join('/tmp/notas', 'producao-restrita'));
  const real = carregarConfig(arquivo({ ...base, ambiente: 'producao' }));
  expect(real.pastaEstado).toBe('/tmp/estado');
  expect(real.pastaSaida).toBe('/tmp/notas');
});

test('apelido só com letras, números, hífen e sublinhado', () => {
  const ruim = { ...minimo, clientes: { 'a/b': minimo.clientes.acme } };
  expect(() => carregarConfig(arquivo(ruim))).toThrow(/apelido/);
});

test('ambiente padrão é produção', () => {
  const { ambiente: _, ...semAmbiente } = minimo;
  expect(carregarConfig(arquivo(semAmbiente)).ambiente).toBe('producao');
});

test('~ no início dos caminhos vira a pasta pessoal', async () => {
  const { homedir } = await import('node:os');
  const cfg = carregarConfig(
    arquivo({
      ...minimo,
      ambiente: 'producao',
      certificado: '~/cert.p12',
      pastaSaida: '~/notas',
      pastaEstado: '~',
    }),
  );
  expect([cfg.certificado, cfg.pastaSaida, cfg.pastaEstado]).toEqual([
    join(homedir(), 'cert.p12'),
    join(homedir(), 'notas'),
    homedir(),
  ]);
});

test('cadastrar dois clientes em paralelo grava os dois no arquivo', async () => {
  const caminho = arquivo({ ...minimo, clientes: {} });
  const cfg = carregarConfig(caminho);
  await Promise.all([
    adicionarCliente(caminho, cfg, 'acme', minimo.clientes.acme),
    adicionarCliente(caminho, cfg, 'beta', minimo.clientes.beta),
  ]);
  expect(Object.keys(carregarConfig(caminho).clientes).sort()).toEqual(['acme', 'beta']);
});
