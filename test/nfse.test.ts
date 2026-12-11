import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type JustificativaCancelamento,
  type NfseEmitResult,
  parseNfseXml,
  StatusDistribuicao,
  TipoDocumento,
  TipoEvento,
  UnreadableAuthorizedNfseError,
} from 'open-nfse';
import { NfseClientFake } from 'open-nfse/testing';
import { beforeEach, expect, test } from 'vitest';
import type { Config } from '../src/config.js';
import { criarContadorEmArquivo, criarRegistro, criarRetryStoreEmArquivo } from '../src/estado.js';
import { type ClienteNfse, criarServicoNfse } from '../src/nfse/servico.js';

const dez = { mes: 12, ano: 2026 };
const agora = () => new Date('2026-12-10T15:00:00-03:00');

function config(pasta: string): Config {
  return {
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
}

let pasta: string;
let fake: NfseClientFake<'nt009'>;
let cfg: Config;
let validade: Date;

function montar(cliente: ClienteNfse = fake) {
  return criarServicoNfse({
    cliente,
    config: cfg,
    registro: criarRegistro(cfg.pastaEstado),
    retryStore: criarRetryStoreEmArquivo(cfg.pastaEstado),
    dpsCounter: criarContadorEmArquivo(cfg.pastaEstado),
    agora,
    validadeCertificado: async () => validade,
    caminhoConfig: join(pasta, 'config.json'),
  });
}

/** NFS-e real de exemplo da open-nfse (MIT), ajustada para o emitente e o tomador do teste. */
function notaDoPortal(chave: string, valor: number, dCompet = '2026-12-05') {
  const xml = readFileSync(join(import.meta.dirname, 'fixtures', 'nfse-adn.xml'), 'utf8')
    .replace('<emit><CNPJ>00574753000100', '<emit><CNPJ>11222333000181')
    .replace('<dCompet>2026-03-03', `<dCompet>${dCompet}`)
    .replace('<toma><CPF>01075595363</CPF>', '<toma><CNPJ>99888777000100</CNPJ>')
    .replace('<vServ>51.60', `<vServ>${valor.toFixed(2)}`);
  return { chave, xml };
}

/** Chave de acesso no formato real: município, ambiente, CNPJ, número, AAMM, código e DV. */
function chave(n: number, cnpj = '11222333000181', aamm = '2612'): string {
  return `355030822${cnpj}${String(n).padStart(13, '0')}${aamm}0000000001`;
}

function semearAdn(docs: { chave: string; xml: string }[]) {
  fake.seed.dfe(
    docs.map((d, i) => ({
      nsu: 100 + i,
      chaveAcesso: d.chave,
      tipoDocumento: TipoDocumento.Nfse,
      tipoEvento: null,
      xmlDocumento: d.xml,
      dataHoraGeracao: new Date('2026-12-05T10:00:00Z'),
    })),
  );
}

beforeEach(() => {
  pasta = mkdtempSync(join(tmpdir(), 'nfse-'));
  fake = new NfseClientFake({ layout: 'nt009' });
  cfg = config(pasta);
  validade = new Date('2027-06-01T00:00:00-03:00');
});

test('prévia não emite', async () => {
  const p = await montar().previa(dez);
  expect(p.existentes).toEqual([]);
  expect(p.cliente).toBe('acme');
  expect(p.valor).toBe(5000);
  expect(p.tomador.cnpj).toBe('99888777000100');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('emite, grava PDF e registra', async () => {
  const r = await montar().emitir(dez);
  expect(r.status).toBe('emitida');
  if (r.status !== 'emitida') return;
  expect(r.pdfPath).toBe(
    join(cfg.pastaSaida, `NFS-e ${Number(r.chaveAcesso.slice(23, 36))} acme 2026-12.pdf`),
  );
  expect(existsSync(r.pdfPath ?? '')).toBe(true);
  const notas = await criarRegistro(cfg.pastaEstado).listar(dez);
  expect(notas.map((n) => [n.chaveAcesso, n.origem])).toEqual([[r.chaveAcesso, 'mcp']]);
  expect(existsSync(notas[0]?.xmlPath ?? '')).toBe(true);
  expect(notas[0]?.pdfPath).toBe(r.pdfPath);
});

test('segunda emissão da competência é recusada', async () => {
  const s = montar();
  await s.emitir(dez);
  await expect(s.emitir(dez)).rejects.toThrow(
    'Já existe NFS-e da competência 12/2026 para 99888777000100',
  );
  expect(fake.emittedChaves).toHaveLength(1);
});

test('nota emitida pelo portal (ADN) bloqueia nova emissão', async () => {
  semearAdn([notaDoPortal(chave(1), 5000)]);
  await expect(montar().emitir(dez)).rejects.toThrow('Já existe NFS-e da competência 12/2026');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('falha transitória fica pendente e bloqueia nova tentativa', async () => {
  fake.failNextEmit({ kind: 'transient', message: 'timeout' });
  const s = montar();
  const r = await s.emitir(dez);
  expect(r.status).toBe('pendente');
  await expect(s.emitir(dez)).rejects.toThrow('Há uma emissão pendente para 12/2026');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('autorizada com resposta ilegível é registrada e não reemite', async () => {
  const ilegivel = new UnreadableAuthorizedNfseError({
    chaveAcesso: '35503082211222333000181000000000000126120000000001',
    idDps: 'DPS1',
    xmlNfse: undefined,
  } as ConstructorParameters<typeof UnreadableAuthorizedNfseError>[0]);
  let chamadas = 0;
  const cliente: ClienteNfse = {
    ...fakeComoCliente(),
    emitir: (async () => {
      chamadas++;
      throw ilegivel;
    }) as ClienteNfse['emitir'],
  };
  const s = montar(cliente);
  const r = await s.emitir(dez);
  expect(r.status).toBe('autorizada-ilegivel');
  const notas = await criarRegistro(cfg.pastaEstado).listar(dez);
  expect(notas[0]?.situacao).toBe('autorizada-ilegivel');
  await expect(s.emitir(dez)).rejects.toThrow('Já existe NFS-e');
  expect(chamadas).toBe(1);
});

test('rejeição vira mensagem com o código', async () => {
  fake.failNextEmit({ kind: 'rejection', codigo: 'E0014', descricao: 'DPS já existe' });
  await expect(montar().emitir(dez)).rejects.toThrow(/^Rejeitada pela SEFIN \[E0014\]/);
});

test('listar soma notas do MCP e do ADN e avança o cursor', async () => {
  const s = montar();
  await s.emitir(dez);
  semearAdn([notaDoPortal(chave(1), 5000)]);
  const r = await s.listar(dez);
  expect(r.notas).toHaveLength(2);
  expect(r.total).toBe(10000);
  expect(await criarRegistro(cfg.pastaEstado).ultimoNsu()).toBeGreaterThan(0);
});

function fakeComoCliente(): ClienteNfse {
  return {
    emitir: fake.emitir.bind(fake) as ClienteNfse['emitir'],
    fetchByNsu: fake.fetchByNsu.bind(fake),
    replayPendingEvents: fake.replayPendingEvents.bind(fake),
    gerarDanfse: fake.gerarDanfse.bind(fake),
    cancelar: fake.cancelar.bind(fake),
    fetchByChave: fake.fetchByChave.bind(fake),
  };
}

test('nota do ADN de outro mês ou de outro emitente não conta', async () => {
  const outroEmitente = notaDoPortal(chave(2, '11444777000161'), 500);
  outroEmitente.xml = outroEmitente.xml.replace(
    '<emit><CNPJ>11222333000181',
    '<emit><CNPJ>11444777000161',
  );
  semearAdn([
    notaDoPortal(chave(1, undefined, '2611'), 5000, '2026-11-30'),
    outroEmitente,
    notaDoPortal(chave(3), 5000, '2026-12-01'),
  ]);
  const r = await montar().listar(dez);
  expect(r.notas.map((n) => n.chaveAcesso)).toEqual([chave(3)]);
});

test('reenvio autorizado da pendente é registrado e impede nova emissão', async () => {
  fake.failNextEmit({ kind: 'transient', message: 'timeout' });
  const s1 = montar();
  expect((await s1.emitir(dez)).status).toBe('pendente');
  const pendente = (await criarRetryStoreEmArquivo(cfg.pastaEstado).list())[0];
  // Emissão real num fake à parte, para ter um NfseEmitResult legítimo.
  const outro = new NfseClientFake({ layout: 'nt009' });
  const ok = await criarServicoNfse({
    cliente: outro,
    config: { ...cfg, pastaSaida: join(pasta, 'o'), pastaEstado: join(pasta, 'o') },
    registro: criarRegistro(join(pasta, 'o')),
    retryStore: criarRetryStoreEmArquivo(join(pasta, 'o')),
    dpsCounter: criarContadorEmArquivo(join(pasta, 'o')),
    agora,
    validadeCertificado: async () => validade,
    caminhoConfig: join(pasta, 'config.json'),
  }).emitir(dez);
  if (ok.status !== 'emitida' || !pendente) throw new Error('fixture');
  let emitiu = 0;
  const cliente: ClienteNfse = {
    ...fakeComoCliente(),
    emitir: (async () => {
      emitiu++;
      throw new Error('não deveria emitir');
    }) as ClienteNfse['emitir'],
    replayPendingEvents: async (store) => {
      await store?.delete(pendente.id);
      return [
        {
          id: pendente.id,
          status: 'success_emission',
          emission: emissaoDoFake(outro, ok.chaveAcesso),
        },
      ];
    },
  };
  await expect(montar(cliente).emitir(dez)).rejects.toThrow(
    'Já existe NFS-e da competência 12/2026',
  );
  expect(emitiu).toBe(0);
  const notas = await criarRegistro(cfg.pastaEstado).listar(dez);
  expect(notas).toHaveLength(1);
  expect(notas[0]?.pdfPath && existsSync(notas[0].pdfPath)).toBe(true);
});

/** O fake guarda o NfseEmitResult completo só no estado interno. */
function emissaoDoFake(f: NfseClientFake<'nt009'>, chave: string): NfseEmitResult {
  const estado = (f as unknown as { state: { emitted: Map<string, NfseEmitResult> } }).state;
  const r = estado.emitted.get(chave);
  if (!r) throw new Error('fixture');
  return r;
}

test('ME/EPP informa o percentual aproximado do Simples (pTotTribSN)', async () => {
  const r = await montar().emitir(dez);
  if (r.status !== 'emitida') throw new Error('não emitiu');
  const trib = emissaoDoFake(fake, r.chaveAcesso).nfse.infNFSe.DPS.infDPS.valores.trib;
  expect(trib?.totTrib).toEqual({ pTotTribSN: 6 });
});

test('dCompet é o dia de hoje no fuso local, e o último dia nos meses passados', async () => {
  const s = montar();
  const r = await s.emitir(dez);
  if (r.status !== 'emitida') throw new Error('não emitiu');
  const d = emissaoDoFake(fake, r.chaveAcesso).nfse.infNFSe.DPS.infDPS.dCompet;
  expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2026, 12, 10]);
  const r2 = await montar().emitir({ mes: 11, ano: 2026 });
  if (r2.status !== 'emitida') throw new Error('não emitiu');
  const d2 = emissaoDoFake(fake, r2.chaveAcesso).nfse.infNFSe.DPS.infDPS.dCompet;
  expect([d2.getFullYear(), d2.getMonth() + 1, d2.getDate()]).toEqual([2026, 11, 30]);
});

// Achados da revisão final.

test('C1: falha ao gravar o PDF não tira a nota do registro', async () => {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(pasta, 'arquivo'), 'x');
  cfg = { ...cfg, pastaSaida: join(pasta, 'arquivo', 'sub') };
  const s = montar();
  const r = await s.emitir(dez);
  expect(r.status).toBe('emitida');
  if (r.status === 'emitida') expect(r.pdfPath).toBeNull();
  await expect(s.emitir(dez)).rejects.toThrow('Já existe NFS-e');
  expect(fake.emittedChaves).toHaveLength(1);
});

test('I1: ADN recusando a consulta impede a emissão', async () => {
  const cliente: ClienteNfse = {
    ...fakeComoCliente(),
    fetchByNsu: async () =>
      ({
        status: StatusDistribuicao.Rejeicao,
        documentos: [],
        alertas: [],
        erros: [{ codigo: 'E2220', descricao: 'certificado sem permissão' }],
        ultimoNsu: 0,
      }) as unknown as Awaited<ReturnType<ClienteNfse['fetchByNsu']>>,
  };
  await expect(montar(cliente).emitir(dez)).rejects.toThrow('ADN recusou a consulta');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('I2: duas emissões simultâneas geram uma nota só', async () => {
  const s = montar();
  const r = await Promise.allSettled([s.emitir(dez), montar().emitir(dez)]);
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(fake.emittedChaves).toHaveLength(1);
});

test('I2: trava de processo morto é retomada', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(cfg.pastaEstado, { recursive: true });
  writeFileSync(join(cfg.pastaEstado, 'emitir.lock'), '999999');
  expect((await montar().emitir(dez)).status).toBe('emitida');
});

test('I2b: reenvio autorizado é registrado mesmo sem o pendentes.json', async () => {
  const outro = new NfseClientFake({ layout: 'nt009' });
  const ok = await criarServicoNfse({
    cliente: outro,
    config: { ...cfg, pastaSaida: join(pasta, 'o'), pastaEstado: join(pasta, 'o') },
    registro: criarRegistro(join(pasta, 'o')),
    retryStore: criarRetryStoreEmArquivo(join(pasta, 'o')),
    dpsCounter: criarContadorEmArquivo(join(pasta, 'o')),
    agora,
    validadeCertificado: async () => validade,
    caminhoConfig: join(pasta, 'config.json'),
  }).emitir(dez);
  if (ok.status !== 'emitida') throw new Error('fixture');
  const cliente: ClienteNfse = {
    ...fakeComoCliente(),
    replayPendingEvents: async () => [
      { id: 'x', status: 'success_emission', emission: emissaoDoFake(outro, ok.chaveAcesso) },
    ],
  };
  await expect(montar(cliente).emitir(dez)).rejects.toThrow('Já existe NFS-e');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('I3: documento ilegível de terceiro é ignorado; o próprio fica registrado como ilegível', async () => {
  const terceiro = notaDoPortal(chave(4, '00574753000100'), 1);
  terceiro.xml = '<lixo/>';
  const proprio = { chave: chave(9), xml: '<lixo/>' };
  semearAdn([terceiro, proprio]);
  const r = await montar().listar(dez);
  expect(r.notas.map((n) => [n.chaveAcesso, n.situacao])).toEqual([
    [proprio.chave, 'autorizada-ilegivel'],
  ]);
});

test('consulta ao ADN informa o CNPJ do emitente', async () => {
  const chamadas: Parameters<ClienteNfse['fetchByNsu']>[0][] = [];
  const cliente: ClienteNfse = {
    ...fakeComoCliente(),
    fetchByNsu: async (p) => {
      chamadas.push(p);
      return fake.fetchByNsu(p);
    },
  };
  await montar(cliente).listar(dez);
  expect(chamadas[0]).toMatchObject({ cnpjConsulta: cfg.emitente.cnpj });
});

test('rejeição mostra o complemento da SEFIN', async () => {
  fake.failNextEmit({
    kind: 'rejection',
    codigo: 'E1235',
    descricao: 'Falha no esquema XML do DF-e.',
    complemento: "campo 'pTotTribSN' inválido",
  });
  await expect(montar().emitir(dez)).rejects.toThrow(
    "Falha no esquema XML do DF-e. (campo 'pTotTribSN' inválido)",
  );
});

test('dhEmi sai 1 minuto antes de agora, para a SEFIN com relógio atrasado não recusar (E0008)', async () => {
  const r = await montar().emitir(dez);
  if (r.status !== 'emitida') throw new Error('não emitiu');
  const dhEmi = emissaoDoFake(fake, r.chaveAcesso).nfse.infNFSe.DPS.infDPS.dhEmi;
  expect(dhEmi.getTime()).toBe(agora().getTime() - 60_000);
});

// Vários clientes.

const beta = { cnpj: '11444777000161', nome: 'BETA LTDA', valorPadrao: 800 };

test('nota de um cliente não bloqueia outro no mesmo mês', async () => {
  cfg = { ...cfg, clientes: { ...cfg.clientes, beta } };
  const s = montar();
  expect((await s.emitir(dez, { cliente: 'acme' })).status).toBe('emitida');
  const r = await s.emitir(dez, { cliente: 'beta' });
  expect(r.status).toBe('emitida');
  const tomadores = (await criarRegistro(cfg.pastaEstado).listar(dez)).map((n) => n.tomadorCnpj);
  expect(tomadores.sort()).toEqual(['11444777000161', '99888777000100']);
});

test('com vários clientes, emitir sem cliente lista os apelidos', async () => {
  cfg = { ...cfg, clientes: { ...cfg.clientes, beta } };
  await expect(montar().emitir(dez)).rejects.toThrow('acme, beta');
});

test('segunda nota do mesmo cliente no mês só com mesmoAssim', async () => {
  const s = montar();
  await s.emitir(dez);
  await expect(s.emitir(dez)).rejects.toThrow('mesmoAssim');
  expect((await s.previa(dez)).existentes).toHaveLength(1);
  expect((await s.emitir(dez, { mesmoAssim: true })).status).toBe('emitida');
  expect(fake.emittedChaves).toHaveLength(2);
});

test('nota ilegível do ADN bloqueia todos os clientes do mês', async () => {
  cfg = { ...cfg, clientes: { ...cfg.clientes, beta } };
  semearAdn([{ chave: chave(7), xml: '<nao-e-nfse/>' }]);
  const s = montar();
  await expect(s.emitir(dez, { cliente: 'acme' })).rejects.toThrow('Já existe NFS-e');
  await expect(s.emitir(dez, { cliente: 'beta' })).rejects.toThrow('Já existe NFS-e');
  expect((await s.emitir(dez, { cliente: 'beta', mesmoAssim: true })).status).toBe('emitida');
});

test('PDF com nome repetido ganha sufixo em vez de sobrescrever', async () => {
  cfg = { ...cfg, nomePdf: 'nota {cliente} {MM}.pdf' };
  const s = montar();
  const a = await s.emitir(dez);
  const b = await s.emitir(dez, { mesmoAssim: true });
  if (a.status !== 'emitida' || b.status !== 'emitida') throw new Error('não emitiu');
  expect(a.pdfPath).toBe(join(cfg.pastaSaida, 'nota acme 12.pdf'));
  expect(b.pdfPath).toBe(join(cfg.pastaSaida, 'nota acme 12 (2).pdf'));
});

test('listar filtra por cliente', async () => {
  cfg = { ...cfg, clientes: { ...cfg.clientes, beta } };
  const s = montar();
  await s.emitir(dez, { cliente: 'acme' });
  await s.emitir(dez, { cliente: 'beta' });
  expect((await s.listar(dez)).total).toBe(5800);
  expect((await s.listar(dez, 'beta')).notas.map((n) => n.valor)).toEqual([800]);
});

test('nota ilegível do ADN usa a competência, o valor e o tomador da DPS, não o mês da chave', async () => {
  const xml =
    '<quebrado><dCompet>2026-12-20</dCompet><toma><CNPJ>99888777000100</CNPJ></toma>' +
    '<vServ>700.00</vServ>';
  semearAdn([{ chave: chave(8, '11222333000181', '2701'), xml }]);
  const r = await montar().listar(dez, 'acme');
  expect(r.notas.map((n) => [n.situacao, n.valor, n.tomadorCnpj])).toEqual([
    ['autorizada-ilegivel', 700, '99888777000100'],
  ]);
});

test('tomador sem CNPJ aparece com nome legível', () => {
  expect(montar().nomeDoTomador('')).toBe('tomador sem CNPJ');
});

test('trava ocupada diz qual arquivo apagar', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(cfg.pastaEstado, { recursive: true });
  const trava = join(cfg.pastaEstado, 'emitir.lock');
  writeFileSync(trava, String(process.pid));
  await expect(montar().emitir(dez)).rejects.toThrow(trava);
});

const MOTIVO = '1' as JustificativaCancelamento;
const JUSTIFICATIVA = 'Valor emitido errado, nota substituída';

test('cancelar marca a nota, guarda o evento e libera a competência', async () => {
  const s = montar();
  const r = await s.emitir(dez);
  if (r.status !== 'emitida') throw new Error('fixture');
  expect(await s.cancelar(r.chaveAcesso, MOTIVO, JUSTIFICATIVA)).toEqual({ status: 'cancelada' });
  expect(fake.cancelledChaves).toContain(r.chaveAcesso);
  const nota = await criarRegistro(cfg.pastaEstado).buscar(r.chaveAcesso);
  expect(nota?.situacao).toBe('cancelada');
  expect(existsSync(join(cfg.pastaEstado, 'xml', `${r.chaveAcesso}-cancelamento.xml`))).toBe(true);
  expect((await s.listar(dez)).total).toBe(0);
  expect((await s.emitir(dez)).status).toBe('emitida');
  await expect(s.cancelar(r.chaveAcesso, MOTIVO, JUSTIFICATIVA)).rejects.toThrow(
    'já está cancelada',
  );
});

test('cancelar recusa chave de outro emitente, inválida ou desconhecida', async () => {
  const s = montar();
  await expect(s.cancelar(chave(1, '11444777000161'), MOTIVO, JUSTIFICATIVA)).rejects.toThrow(
    'não foi emitida por 11222333000181',
  );
  await expect(s.cancelar('123', MOTIVO, JUSTIFICATIVA)).rejects.toThrow('50 caracteres');
  await expect(s.cancelar(chave(9), MOTIVO, JUSTIFICATIVA)).rejects.toThrow('Não achei a nota');
  expect(fake.cancelledChaves).toHaveLength(0);
});

test('cancelamento recusado pela SEFIN deixa a nota autorizada', async () => {
  const s = montar();
  const r = await s.emitir(dez);
  if (r.status !== 'emitida') throw new Error('fixture');
  fake.failNextCancel({ kind: 'rejection', codigo: 'E0840', descricao: 'Prazo expirado' });
  await expect(s.cancelar(r.chaveAcesso, MOTIVO, JUSTIFICATIVA)).rejects.toThrow('[E0840]');
  expect((await criarRegistro(cfg.pastaEstado).buscar(r.chaveAcesso))?.situacao).toBe('autorizada');
});

test('cancelamento feito no portal chega pelo ADN e libera a competência', async () => {
  const nota = notaDoPortal(chave(1), 5000);
  fake.seed.dfe([
    {
      nsu: 100,
      chaveAcesso: nota.chave,
      tipoDocumento: TipoDocumento.Nfse,
      tipoEvento: null,
      xmlDocumento: nota.xml,
      dataHoraGeracao: new Date('2026-12-05T10:00:00Z'),
    },
    {
      nsu: 101,
      chaveAcesso: nota.chave,
      tipoDocumento: TipoDocumento.Evento,
      tipoEvento: TipoEvento.Cancelamento,
      xmlDocumento: '<evento/>',
      dataHoraGeracao: new Date('2026-12-06T10:00:00Z'),
    },
  ]);
  const s = montar();
  const r = await s.listar(dez);
  expect(r.notas.map((n) => n.situacao)).toEqual(['cancelada']);
  expect(r.total).toBe(0);
  expect((await s.emitir(dez)).status).toBe('emitida');
});

test('baixar devolve o PDF do disco ou gera de novo se sumiu', async () => {
  const s = montar();
  const r = await s.emitir(dez);
  if (r.status !== 'emitida' || !r.pdfPath) throw new Error('fixture');
  expect((await s.baixar(r.chaveAcesso)).pdfPath).toBe(r.pdfPath);
  rmSync(r.pdfPath);
  const novo = await s.baixar(r.chaveAcesso);
  expect(existsSync(novo.pdfPath)).toBe(true);
  expect((await criarRegistro(cfg.pastaEstado).buscar(r.chaveAcesso))?.pdfPath).toBe(novo.pdfPath);
});

test('faturamento soma os 12 meses anteriores e o ano, sem canceladas', async () => {
  semearAdn([
    notaDoPortal(chave(1, undefined, '2512'), 1000, '2025-12-10'),
    notaDoPortal(chave(2, undefined, '2511'), 300, '2025-11-10'), // fora da janela
    notaDoPortal(chave(3, undefined, '2611'), 2000, '2026-11-10'),
    notaDoPortal(chave(4), 4000, '2026-12-05'), // a própria competência não entra no RBT12
  ]);
  const s = montar();
  const nova = await s.emitir({ mes: 6, ano: 2026 }, { valor: 700 });
  if (nova.status !== 'emitida') throw new Error('fixture');
  await s.cancelar(nova.chaveAcesso, MOTIVO, JUSTIFICATIVA);
  const f = await s.faturamento(dez);
  expect(f.meses).toHaveLength(12);
  expect(f.meses[0]?.competencia).toEqual({ mes: 12, ano: 2025 });
  expect(f.meses[11]?.competencia).toEqual({ mes: 11, ano: 2026 });
  expect(f.rbt12).toBe(3000);
  expect(f.ano).toBe(6000);
});

test('no primeiro ano o RBT12 do faturamento é o proporcional, o mesmo do DAS', async () => {
  cfg.simples = { anexo: 'III', folhaMensal: 0, inicioAtividade: { ano: 2026, mes: 6 } };
  // 10 mil por mês de jun a dez/2026: 6 meses antes de dez, RBT12 proporcional de 120 mil.
  semearAdn(
    [6, 7, 8, 9, 10, 11, 12].map((mes) => {
      const mm = String(mes).padStart(2, '0');
      return notaDoPortal(chave(mes, undefined, `26${mm}`), 10_000, `2026-${mm}-10`);
    }),
  );
  const s = montar();
  const f = await s.faturamento(dez);
  expect(f.rbt12).toBe(120_000);
  expect(f.rbt12).toBe((await s.calcularDas(dez)).rbt12);
});

test('aviso do certificado: vencido, perto de vencer e longe', async () => {
  validade = new Date('2027-06-01T00:00:00-03:00');
  expect(await montar().avisoCertificado()).toBeUndefined();
  validade = new Date('2026-12-20T15:00:00-03:00');
  expect(await montar().avisoCertificado()).toContain('vence em 10 dias');
  validade = new Date('2026-12-01T00:00:00-03:00');
  expect(await montar().avisoCertificado()).toContain('venceu em 01/12/2026');
});

test('cadastrar cliente grava no config e já vale para emitir', async () => {
  const caminho = join(pasta, 'config.json');
  const { pastaEstado: _e, pastaSaida: _s, ...noArquivo } = cfg;
  writeFileSync(caminho, JSON.stringify({ ...noArquivo, pastaEstado: pasta, pastaSaida: pasta }));
  const s = montar();
  await s.cadastrarCliente('beta', { cnpj: '11444777000161', nome: 'BETA SA', valorPadrao: 900 });
  const salvo = JSON.parse(readFileSync(caminho, 'utf8'));
  expect(salvo.clientes.beta).toEqual({
    cnpj: '11444777000161',
    nome: 'BETA SA',
    valorPadrao: 900,
  });
  expect(salvo.clientes.acme.cnpj).toBe('99888777000100');
  expect((await s.previa(dez, 'beta')).valor).toBe(900);

  await expect(
    s.cadastrarCliente('beta', { cnpj: '22333444000181', nome: 'X', valorPadrao: 1 }),
  ).rejects.toThrow('já está no config');
  await expect(
    s.cadastrarCliente('gama', { cnpj: '99888777000100', nome: 'X', valorPadrao: 1 }),
  ).rejects.toThrow('mesmo CNPJ');
  await expect(
    s.cadastrarCliente('delta', { cnpj: '123', nome: 'X', valorPadrao: 1 }),
  ).rejects.toThrow('14 dígitos');
  expect(Object.keys(JSON.parse(readFileSync(caminho, 'utf8')).clientes)).toEqual(['acme', 'beta']);
});

test('evento de cancelamento usa o chNFSe do XML', async () => {
  const nota = notaDoPortal(chave(1), 5000);
  fake.seed.dfe([
    {
      nsu: 100,
      chaveAcesso: nota.chave,
      tipoDocumento: TipoDocumento.Nfse,
      tipoEvento: null,
      xmlDocumento: nota.xml,
      dataHoraGeracao: new Date('2026-12-05T10:00:00Z'),
    },
    {
      nsu: 101,
      chaveAcesso: chave(77),
      tipoDocumento: TipoDocumento.Evento,
      tipoEvento: TipoEvento.Cancelamento,
      xmlDocumento: `<evento><infEvento><pedRegEvento><infPedReg><chNFSe>${nota.chave}</chNFSe></infPedReg></pedRegEvento></infEvento></evento>`,
      dataHoraGeracao: new Date('2026-12-06T10:00:00Z'),
    },
  ]);
  expect((await montar().listar(dez)).notas.map((n) => n.situacao)).toEqual(['cancelada']);
});

test('estado de versão anterior relê o ADN: cancelada perde o PDF sem marca', async () => {
  const nota = notaDoPortal(chave(1), 5000);
  fake.seed.dfe([
    {
      nsu: 100,
      chaveAcesso: nota.chave,
      tipoDocumento: TipoDocumento.Nfse,
      tipoEvento: null,
      xmlDocumento: nota.xml,
      dataHoraGeracao: new Date('2026-12-05T10:00:00Z'),
    },
    {
      nsu: 101,
      chaveAcesso: chave(77),
      tipoDocumento: TipoDocumento.Evento,
      tipoEvento: TipoEvento.Cancelamento,
      xmlDocumento: `<evento><chNFSe>${nota.chave}</chNFSe></evento>`,
      dataHoraGeracao: new Date('2026-12-06T10:00:00Z'),
    },
  ]);
  // Cancelada pelo código antigo: o registro guardou o PDF de antes do cancelamento.
  const pdfAntigo = join(pasta, 'antigo.pdf');
  writeFileSync(pdfAntigo, 'sem marca');
  await criarRegistro(cfg.pastaEstado).adicionar({
    chaveAcesso: nota.chave,
    competencia: dez,
    tomadorCnpj: '99888777000100',
    valor: 5000,
    xmlPath: join(pasta, 'x.xml'),
    pdfPath: pdfAntigo,
    origem: 'adn',
    situacao: 'cancelada',
  });
  fake.seed.nfse(nota.chave, {
    chaveAcesso: nota.chave,
    xmlNfse: nota.xml,
    nfse: parseNfseXml(nota.xml),
  } as NfseEmitResult);
  writeFileSync(
    join(cfg.pastaEstado, 'nsu.json'),
    JSON.stringify({ ultimoNsu: 101, eventos: true }),
  );
  expect((await montar().baixar(nota.chave)).pdfPath).not.toBe(pdfAntigo);
});

test('baixar nota cancelada gera PDF novo com a marca', async () => {
  const s = montar();
  const r = await s.emitir(dez);
  if (r.status !== 'emitida' || !r.pdfPath) throw new Error('fixture');
  await s.cancelar(r.chaveAcesso, MOTIVO, JUSTIFICATIVA);
  const opcoes: unknown[] = [];
  const espia = fake.gerarDanfse.bind(fake);
  fake.gerarDanfse = async (n, o) => {
    opcoes.push(o);
    return espia(n, o);
  };
  const b = await s.baixar(r.chaveAcesso);
  expect(b.pdfPath).not.toBe(r.pdfPath);
  expect(opcoes).toEqual([{ situacao: 'cancelada' }]);
  // O PDF com a marca é reaproveitado: não cria "(3)", "(4)" a cada chamada.
  expect((await s.baixar(r.chaveAcesso)).pdfPath).toBe(b.pdfPath);
  expect(opcoes).toHaveLength(1);
});

test('contador de nDPS sobe até o maior número visto no ADN, legível ou não', async () => {
  const comDps = (n: number) =>
    notaDoPortal(chave(n), 100, '2026-11-05').xml.replace(
      '<serie>3</serie><nDPS>5306</nDPS>',
      `<serie>900</serie><nDPS>${n}</nDPS>`,
    );
  const ilegivel = '<quebrado><serie>900</serie><nDPS>25</nDPS>';
  semearAdn([
    { chave: chave(20), xml: comDps(20) },
    { chave: chave(25), xml: ilegivel },
    { chave: chave(3), xml: comDps(3) },
  ]);
  await montar().listar(dez);
  const escopo = { emitenteCnpj: cfg.emitente.cnpj, serie: '900' };
  expect(await criarContadorEmArquivo(cfg.pastaEstado).next(escopo)).toBe('26');
});

test('com perfil do Simples a nota leva a alíquota efetiva do mês', async () => {
  cfg.simples = { anexo: 'III', folhaMensal: 0 };
  // 12 meses de 25 mil antes de dez/2026: RBT12 de 300 mil, alíquota efetiva de 8,08%.
  semearAdn(
    Array.from({ length: 12 }, (_, i) => {
      const d = new Date(2025, 11 + i, 10);
      const aamm = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}`;
      const dia = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-10`;
      return notaDoPortal(chave(i + 1, undefined, aamm), 25_000, dia);
    }),
  );
  const s = montar();
  expect((await s.previa(dez)).percentualTributos).toBe(8.08);
  const r = await s.emitir(dez);
  if (r.status !== 'emitida') throw new Error('fixture');
  const { nfse } = await fake.fetchByChave(r.chaveAcesso);
  expect(JSON.stringify(nfse.infNFSe.DPS.infDPS.valores)).toContain('"pTotTribSN":8.08');
  const d = await s.calcularDas(dez);
  expect(d.receitaMes).toBe(5000);
  expect(d.valor).toBe(404);
});

test('sem perfil do Simples a nota leva o percentual fixo do config', async () => {
  expect((await montar().previa(dez)).percentualTributos).toBe(6);
  await expect(montar().calcularDas(dez)).rejects.toThrow('perfil do Simples');
});

test('percentual diferente do mostrado na prévia não emite', async () => {
  cfg.simples = { anexo: 'III', folhaMensal: 0 };
  const s = montar();
  await expect(s.emitir(dez, { percentualEsperado: 5 })).rejects.toThrow('Nada foi transmitido');
  expect(fake.emittedChaves).toHaveLength(0);
});

test('perfil sem histórico de 12 meses avisa que o RBT12 pode estar baixo', async () => {
  cfg.simples = { anexo: 'III', folhaMensal: 0 };
  const p = await montar().previa(dez);
  expect(p.avisoPercentual).toContain('subestimado');
  cfg.simples = { anexo: 'III', folhaMensal: 0, inicioAtividade: { ano: 2026, mes: 6 } };
  expect((await montar().previa(dez)).avisoPercentual).toBeUndefined();
});

test('nota ilegível sem valor no período avisa que o DAS pode estar subestimado', async () => {
  cfg.simples = { anexo: 'III', folhaMensal: 0, inicioAtividade: { ano: 2026, mes: 6 } };
  semearAdn([{ chave: chave(9), xml: '<lixo/>' }]);
  const d = await montar().calcularDas(dez);
  expect(d.receitaMes).toBe(0);
  expect(d.aviso).toContain('ilegível sem valor');
});

test('cálculo do DAS recusa com NFS-e pendente de reenvio', async () => {
  cfg.simples = { anexo: 'III', folhaMensal: 0 };
  fake.failNextEmit({ kind: 'transient', message: 'timeout' });
  const s = montar();
  expect((await s.emitir(dez)).status).toBe('pendente');
  const semReenvio: ClienteNfse = { ...fakeComoCliente(), replayPendingEvents: async () => [] };
  await expect(montar(semReenvio).calcularDas(dez)).rejects.toThrow('pendente de reenvio');
});
