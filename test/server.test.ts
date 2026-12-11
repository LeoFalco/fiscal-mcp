import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { NfseClientFake } from 'open-nfse/testing';
import { beforeEach, expect, test } from 'vitest';
import type { Config } from '../src/config.js';
import type { ServicoDas } from '../src/das.js';
import { criarContadorEmArquivo, criarRegistro, criarRetryStoreEmArquivo } from '../src/estado.js';
import { criarServicoNfse, type ServicoNfse } from '../src/nfse/servico.js';
import { criarServidor } from '../src/server.js';

let cliente: Client;
let fake: NfseClientFake<'nt009'>;
let resposta: 'accept' | 'decline' | 'cancel';
let perguntas: string[];
let conteudo: Record<string, string | number> | undefined;
let esquemas: unknown[];
let pasta: string;
let validade: Date;

/** Cliente MCP que responde à pergunta de confirmação; sem resposta, não declara o recurso. */
function clienteMcp(responde = true): Client {
  const c = new Client(
    { name: 'teste', version: '1' },
    { capabilities: responde ? { elicitation: {} } : {} },
  );
  if (responde) {
    c.setRequestHandler(ElicitRequestSchema, async (req) => {
      perguntas.push(req.params.message);
      if ('requestedSchema' in req.params) esquemas.push(req.params.requestedSchema);
      return { action: resposta, ...(conteudo ? { content: conteudo } : {}) };
    });
  }
  return c;
}

beforeEach(async () => {
  resposta = 'accept';
  perguntas = [];
  conteudo = undefined;
  esquemas = [];
  validade = new Date('2027-06-01T00:00:00-03:00');
  pasta = mkdtempSync(join(tmpdir(), 'srv-'));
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
    dpsCounter: criarContadorEmArquivo(cfg.pastaEstado),
    agora,
    validadeCertificado: async () => validade,
    caminhoConfig: join(pasta, 'config.json'),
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

test('lista as ferramentas', async () => {
  const { tools } = await cliente.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    'baixar_nfse',
    'cadastrar_cliente',
    'calcular_das',
    'cancelar_nfse',
    'declarar_simples',
    'emitir_nfse',
    'gerar_das',
    'listar_nfse_do_mes',
    'resumo_faturamento',
  ]);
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
      percentualTributos: 6,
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
  } as unknown as ServicoNfse;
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

test('segunda nota na competência avisa já na primeira linha da pergunta', async () => {
  await texto('emitir_nfse', { confirmar: true });
  const r = await texto('emitir_nfse', { confirmar: true, mesmoAssim: true });
  expect(r.erro).toBe(false);
  expect(perguntas).toHaveLength(2);
  expect(perguntas[1]?.split('\n')[0]).toBe(
    'Emitir uma SEGUNDA NFS-e de R$ 5.000,00 para acme em 12/2026? Já existe nota nesta competência.',
  );
  expect(fake.emittedChaves).toHaveLength(2);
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
  } as unknown as ServicoNfse;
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

const JUSTIFICATIVA = 'Valor emitido errado na nota';

async function emitida(): Promise<string> {
  await texto('emitir_nfse', { confirmar: true });
  const ch = fake.emittedChaves[0];
  if (!ch) throw new Error('fixture');
  perguntas = [];
  return ch;
}

test('cancelar sem confirmar mostra a nota e não cancela', async () => {
  const ch = await emitida();
  const r = await texto('cancelar_nfse', {
    chave: ch,
    motivo: 'erro-emissao',
    justificativa: JUSTIFICATIVA,
  });
  expect(r.erro).toBe(false);
  expect(r.texto).toContain('5.000,00');
  expect(r.texto).toContain('confirmar: true');
  expect(fake.cancelledChaves).toHaveLength(0);
});

test('cancelar pergunta na tela e só cancela com o aceite', async () => {
  const ch = await emitida();
  const args = { chave: ch, motivo: 'erro-emissao', justificativa: JUSTIFICATIVA, confirmar: true };
  resposta = 'decline';
  expect((await texto('cancelar_nfse', args)).texto).toContain('Nada foi transmitido');
  expect(fake.cancelledChaves).toHaveLength(0);
  resposta = 'accept';
  const r = await texto('cancelar_nfse', args);
  expect(r.texto).toContain('cancelada');
  expect(perguntas[1]?.split('\n')[0]).toMatch(/^Cancelar a NFS-e \d+ de R\$ 5\.000,00 para acme/);
  expect(perguntas[1]?.split('\n')[1]).toBe('Ambiente: Produção restrita (teste, sem validade)');
  expect(fake.cancelledChaves).toEqual([ch]);
  const l = await texto('listar_nfse_do_mes', { competencia: '12/2026' });
  expect(l.texto).toContain('cancelada');
  expect(l.texto).toContain('total R$ 0,00');
});

test('justificativa curta é recusada antes de tudo', async () => {
  const ch = await emitida();
  const r = await texto('cancelar_nfse', {
    chave: ch,
    motivo: 'outros',
    justificativa: 'curta',
    confirmar: true,
  });
  expect(r.erro).toBe(true);
  expect(perguntas).toHaveLength(0);
});

test('baixar devolve o PDF', async () => {
  const ch = await emitida();
  const r = await texto('baixar_nfse', { chave: ch });
  expect(r.texto).toMatch(/PDF: .*NFS-e \d+ acme 2026-12\.pdf/);
});

test('resumo de faturamento mostra RBT12 e o teto', async () => {
  const r = await texto('resumo_faturamento', { competencia: '12/2026' });
  expect(r.erro).toBe(false);
  expect(r.texto).toContain('RBT12 para o DAS de 12/2026: R$ 0,00');
  expect(r.texto).toContain('teto de R$ 4.800.000,00');
});

test('prévia avisa do certificado perto de vencer', async () => {
  validade = new Date('2026-12-25T00:00:00-03:00');
  const r = await texto('emitir_nfse', {});
  expect(r.texto).toContain('Atenção: O certificado vence em 15 dias');
});

test('cadastrar cliente com apelido inválido é recusado', async () => {
  const r = await texto('cadastrar_cliente', {
    apelido: 'a/b',
    cnpj: '11.444.777/0001-61',
    nome: 'BETA',
    valorPadrao: 10,
  });
  expect(r.erro).toBe(true);
});

test('a prévia mostra o percentual de tributos do Simples', async () => {
  const r = await texto('emitir_nfse', {});
  expect(r.texto).toContain('Tributos do Simples na nota: 6,00%');
});

test('sem config, as ferramentas pedem o configurar_empresa; configurado, funcionam', async () => {
  const { configurarEmpresa } = await import('../src/config.js');
  const caminho = join(pasta, 'novo', 'config.json');
  let montado: ServicoNfse | undefined;
  const obter = () => {
    if (!montado)
      throw new Error('Ainda não há configuração. Configure pela ferramenta configurar_empresa.');
    return montado;
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await criarServidor(
    obter,
    () => new Date('2026-12-10T15:00:00-03:00'),
    async (campos) => {
      const cfg = await configurarEmpresa(caminho, campos);
      montado = { avisoCertificado: async () => undefined } as unknown as ServicoNfse;
      return cfg;
    },
  ).connect(a);
  const c = clienteMcp();
  await c.connect(b);
  const chamar = async (name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    return { erro: r.isError === true, texto: (r.content as { text: string }[])[0]?.text ?? '' };
  };
  expect((await chamar('listar_nfse_do_mes', { competencia: '12/2026' })).texto).toContain(
    'configurar_empresa',
  );
  const incompleto = await chamar('configurar_empresa', { certificado: '~/cert.p12' });
  expect(incompleto.erro).toBe(true);
  expect(incompleto.texto).toContain('emitente');
  const ok = await chamar('configurar_empresa', {
    certificado: '/tmp/cert.p12',
    pastaSaida: '/tmp/notas',
    emitente: { cnpj: '11222333000181', codMunicipio: '3550308' },
    servico: { cTribNac: '010101', cNBS: '115025000', descricao: 'SERVIÇOS' },
    simples: { anexo: 'V', folhaMensal: 3000 },
    integraContador: { ambiente: 'demonstracao' },
  });
  expect(ok.erro).toBe(false);
  expect(ok.texto).toContain('Anexo V');
  expect(ok.texto).toContain('nenhum; cadastre com cadastrar_cliente');
  expect(ok.texto).toContain('security add-generic-password');
  const salvo = JSON.parse(readFileSync(caminho, 'utf8'));
  expect(salvo.simples).toEqual({ anexo: 'V', folhaMensal: 3000 });
  const depois = await chamar('configurar_empresa', { simples: { folhaMensal: 0 } });
  expect(depois.erro).toBe(false);
  expect(JSON.parse(readFileSync(caminho, 'utf8')).simples).toEqual({ anexo: 'V', folhaMensal: 0 });
});

test('configurar_empresa sem perfil do Simples pede anexo e folha num formulário na tela', async () => {
  const { configurarEmpresa } = await import('../src/config.js');
  const caminho = join(pasta, 'form', 'config.json');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await criarServidor(
    () =>
      ({
        avisoCertificado: async () => undefined,
        faturamento: async () => ({
          meses: [{ total: 10_000 }, { total: 0 }, { total: 14_000 }],
        }),
      }) as unknown as ServicoNfse,
    () => new Date('2026-12-10T15:00:00-03:00'),
    (campos) => configurarEmpresa(caminho, campos),
    async () => ({
      razaoSocial: 'EMPRESA TESTE LTDA',
      codMunicipio: '3550308',
      cnae: '6201501',
      anexo: 'V',
    }),
  ).connect(a);
  const c = clienteMcp();
  await c.connect(b);
  const chamar = async (args: Record<string, unknown>) => {
    const r = await c.callTool({ name: 'configurar_empresa', arguments: args });
    return { erro: r.isError === true, texto: (r.content as { text: string }[])[0]?.text ?? '' };
  };
  const base = {
    certificado: '/tmp/cert.p12',
    pastaSaida: '/tmp/notas',
    emitente: { cnpj: '11222333000181' },
    servico: { cTribNac: '010101', cNBS: '115025000', descricao: 'SERVIÇOS' },
  };

  resposta = 'decline';
  const recusou = await chamar(base);
  expect(recusou.erro).toBe(true);
  expect(recusou.texto).toContain('percentualTributosSN');
  expect(() => readFileSync(caminho)).toThrow();

  perguntas = [];
  const fixo = await chamar({ ...base, percentualTributosSN: 6 });
  expect(fixo.texto).toContain('6,00% fixo');
  expect(perguntas).toEqual([]);

  // Config com percentual fixo: o formulário aparece, e um erro nele não esconde o que foi gravado.
  resposta = 'accept';
  conteudo = { anexo: 'V', folhaMensal: 4500, inicioAtividade: '03/2025' };
  const errado = await chamar({ pastaSaida: '/tmp/outra' });
  expect(errado.texto).toContain('Configuração gravada, mas o perfil do Simples não');
  const lido = () => JSON.parse(readFileSync(caminho, 'utf8'));
  // Município veio do CNPJ; anexo do CNAE; folha 28% da média dos meses com nota (12.000).
  expect(lido().emitente.codMunicipio).toBe('3550308');
  expect(esquemas.at(-1)).toMatchObject({
    properties: { anexo: { default: 'V' }, folhaMensal: { default: 3360 } },
  });
  expect(perguntas.at(-1)).toContain('EMPRESA TESTE LTDA, CNAE 6201501');
  expect(lido().pastaSaida).toBe('/tmp/outra');
  expect(lido().simples).toBeUndefined();

  conteudo = { anexo: 'V', folhaMensal: 4500 };
  const ok = await chamar({});
  expect(ok.texto).toContain('Anexo V');
  expect(lido().simples).toEqual({ anexo: 'V', folhaMensal: 4500 });
});

function servidorComDas(das: Partial<ServicoDas>) {
  return { avisoCertificado: async () => undefined, das } as unknown as ServicoNfse;
}

const previaDas = {
  ambiente: 'demonstracao' as const,
  calculo: { receitaMes: 10_000, valor: 600, anexo: 'III', aliquotaEfetiva: 0.06 },
  valoresDevidos: [{ codigoTributo: 1006, valor: 600 }],
  totalSerpro: 600,
};

test('declarar_simples: sem confirmar só simula; com aceite transmite os valores vistos', async () => {
  const declarados: unknown[] = [];
  const das = {
    ambiente: 'demonstracao' as const,
    previa: async () => previaDas,
    declarar: async (p: typeof previaDas) => {
      declarados.push(p.valoresDevidos);
      return {
        idDeclaracao: '00000000202611001',
        recibo: '/tmp/r.pdf',
        declaracao: null,
        mensagens: [],
      };
    },
  } as unknown as ServicoDas;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await criarServidor(servidorComDas(das), () => new Date('2026-12-10T15:00:00-03:00')).connect(a);
  const c = clienteMcp();
  await c.connect(b);
  const chamar = async (args: Record<string, unknown>) =>
    (
      (await c.callTool({ name: 'declarar_simples', arguments: args })).content as {
        text: string;
      }[]
    )[0]?.text ?? '';

  const simulada = await chamar({});
  expect(simulada).toContain('nada transmitido');
  expect(simulada).toContain('PGDAS-D de 11/2026');
  expect(declarados).toHaveLength(0);

  resposta = 'decline';
  expect(await chamar({ confirmar: true })).toContain('Nada foi transmitido');
  expect(declarados).toHaveLength(0);

  resposta = 'accept';
  const feita = await chamar({ confirmar: true });
  expect(feita).toContain('00000000202611001');
  expect(perguntas.at(-1)?.split('\n')[0]).toBe(
    'Transmitir a declaração do PGDAS-D de 11/2026: receita R$ 10.000,00, DAS R$ 600,00?',
  );
  expect(perguntas.at(-1)?.split('\n')[1]).toContain('demonstração');
  expect(declarados).toEqual([previaDas.valoresDevidos]);
});

test('ferramentas do DAS sem Integra Contador explicam o que falta', async () => {
  const r = await texto('gerar_das', {});
  expect(r.erro).toBe(true);
  expect(r.texto).toContain('integraContador');
});
