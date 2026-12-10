import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isPendingEmission,
  type NFSe,
  type NfseClient,
  OpcaoSimplesNacional,
  parseNfseXml,
  ReceitaRejectionError,
  RegimeApuracaoSimplesNacional,
  RegimeEspecialTributacao,
  type RetryStore,
  TipoDocumento,
  UnreadableAuthorizedNfseError,
} from 'open-nfse';
import {
  type Competencia,
  competenciaDeData,
  formatarCompetencia,
  mesmaCompetencia,
  nomeDoPdf,
} from '../competencia.js';
import type { Config } from '../config.js';
import type { NotaRegistrada, Registro } from '../estado.js';
import { explicarRejeicao } from './mensagens.js';

export type ClienteNfse = Pick<
  NfseClient<'nt004'>,
  'emitir' | 'fetchByNsu' | 'replayPendingEvents' | 'gerarDanfse'
>;

export type Previa = {
  competencia: Competencia;
  tomador: { cnpj: string; nome: string };
  valor: number;
  servico: string;
  jaEmitida: NotaRegistrada | null;
};

export type Emitida =
  | { status: 'emitida'; chaveAcesso: string; pdfPath: string }
  | { status: 'pendente'; mensagem: string }
  | { status: 'autorizada-ilegivel'; chaveAcesso: string; mensagem: string };

export type ServicoNfse = ReturnType<typeof criarServicoNfse>;

/** Série das DPS emitidas pela API, separada da numeração do Emissor web. */
export const SERIE = '900';

export function criarServicoNfse(deps: {
  cliente: ClienteNfse;
  config: Config;
  registro: Registro;
  retryStore: RetryStore;
  agora: () => Date;
}) {
  const { cliente, config, registro, retryStore, agora } = deps;

  function dadosDaNota(nfse: NFSe): {
    competencia: Competencia;
    tomadorCnpj: string;
    valor: number;
    prestadorCnpj: string;
  } {
    const inf = nfse.infNFSe.DPS.infDPS;
    const d = inf.dCompet;
    const toma = inf.toma?.identificador;
    const prest = nfse.infNFSe.emit.identificador;
    return {
      // parseNfseXml devolve a data à meia-noite local.
      competencia: competenciaDeData(d),
      tomadorCnpj: toma && 'CNPJ' in toma ? toma.CNPJ : '',
      valor: inf.valores.vServPrest.vServ,
      prestadorCnpj: 'CNPJ' in prest ? prest.CNPJ : '',
    };
  }

  /** Traz do ADN as notas novas do emitente para o registro local. */
  async function sincronizarAdn(): Promise<void> {
    let ultimoNsu = await registro.ultimoNsu();
    for (;;) {
      const r = await cliente.fetchByNsu({ ultimoNsu });
      for (const doc of r.documentos) {
        if (doc.tipoDocumento !== TipoDocumento.Nfse) continue;
        const nfse = parseNfseXml(doc.xmlDocumento);
        const dados = dadosDaNota(nfse);
        if (dados.prestadorCnpj !== config.emitente.cnpj) continue;
        const xmlPath = join(config.pastaEstado, 'xml', `${doc.chaveAcesso}.xml`);
        await gravar(xmlPath, doc.xmlDocumento);
        await registro.adicionar({
          chaveAcesso: doc.chaveAcesso,
          competencia: dados.competencia,
          tomadorCnpj: dados.tomadorCnpj,
          valor: dados.valor,
          xmlPath,
          pdfPath: null,
          origem: 'adn',
          situacao: 'autorizada',
        });
      }
      if (r.ultimoNsu <= ultimoNsu || r.documentos.length === 0) break;
      ultimoNsu = r.ultimoNsu;
      await registro.salvarUltimoNsu(ultimoNsu);
    }
  }

  async function gravar(caminho: string, conteudo: string | Buffer): Promise<void> {
    await mkdir(join(caminho, '..'), { recursive: true });
    await writeFile(caminho, conteudo);
  }

  async function listar(c: Competencia) {
    await sincronizarAdn();
    const notas = await registro.listar(c);
    return { notas, total: notas.reduce((s, n) => s + n.valor, 0) };
  }

  async function notaDoTomador(c: Competencia): Promise<NotaRegistrada | null> {
    const { notas } = await listar(c);
    return notas.find((n) => n.tomadorCnpj === config.tomador.cnpj) ?? null;
  }

  /**
   * Data de competência: hoje no mês corrente; último dia do mês para meses passados.
   * Meia-noite local, porque a open-nfse formata a data no fuso local.
   */
  function dCompet(c: Competencia): Date {
    const hoje = agora();
    if (mesmaCompetencia(c, competenciaDeData(hoje))) {
      return new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
    }
    return new Date(c.ano, c.mes, 0);
  }

  async function registrarAutorizada(
    c: Competencia,
    valor: number,
    emissao: { chaveAcesso: string; xmlNfse: string; nfse: NFSe },
  ): Promise<{ chaveAcesso: string; pdfPath: string }> {
    const { chaveAcesso, xmlNfse, nfse } = emissao;
    const xmlPath = join(config.pastaEstado, 'xml', `${chaveAcesso}.xml`);
    await gravar(xmlPath, xmlNfse);
    const pdfPath = join(config.pastaSaida, nomeDoPdf(c));
    await gravar(pdfPath, await cliente.gerarDanfse(nfse));
    await registro.adicionar({
      chaveAcesso,
      competencia: c,
      tomadorCnpj: config.tomador.cnpj,
      valor,
      xmlPath,
      pdfPath,
      origem: 'mcp',
      situacao: 'autorizada',
    });
    return { chaveAcesso, pdfPath };
  }

  async function registrarIlegivel(
    c: Competencia,
    valor: number,
    e: UnreadableAuthorizedNfseError,
  ) {
    const xmlPath = join(config.pastaEstado, 'xml', `${e.chaveAcesso}.xml`);
    if (e.xmlNfse) await gravar(xmlPath, e.xmlNfse);
    await registro.adicionar({
      chaveAcesso: e.chaveAcesso,
      competencia: c,
      tomadorCnpj: config.tomador.cnpj,
      valor,
      xmlPath,
      pdfPath: null,
      origem: 'mcp',
      situacao: 'autorizada-ilegivel',
    });
  }

  /** Reenvia as DPS pendentes e registra as que a SEFIN autorizou nesse meio-tempo. */
  async function reprocessarPendentes(): Promise<void> {
    for (const item of await cliente.replayPendingEvents(retryStore)) {
      const p = await registro.pendente(item.id);
      if (item.status === 'still_pending' || !p) continue;
      if (item.status === 'success_emission') {
        const nfse = item.emission.nfse as NFSe;
        await registrarAutorizada(p.competencia, p.valor, { ...item.emission, nfse });
      } else if (item.status === 'success_emission_unreadable') {
        await registrarIlegivel(p.competencia, p.valor, item.error);
      }
      await registro.removerPendente(item.id);
    }
  }

  async function previa(c: Competencia, valor = config.valorPadrao): Promise<Previa> {
    return {
      competencia: c,
      tomador: { ...config.tomador },
      valor,
      servico: `${config.servico.cTribNac} / NBS ${config.servico.cNBS}: ${config.servico.descricao}`,
      jaEmitida: await notaDoTomador(c),
    };
  }

  async function emitir(c: Competencia, valor = config.valorPadrao): Promise<Emitida> {
    const rotulo = formatarCompetencia(c);
    await reprocessarPendentes();
    if ((await retryStore.list()).some(isPendingEmission)) {
      throw new Error(
        `Há uma emissão pendente para ${rotulo} (falha de rede ou limite da SEFIN). ` +
          'Tente de novo em alguns minutos: o MCP reenvia a mesma DPS antes de qualquer nova.',
      );
    }
    if (await notaDoTomador(c)) {
      throw new Error(`Já existe NFS-e da competência ${rotulo} para ${config.tomador.cnpj}.`);
    }

    let resultado: Awaited<ReturnType<ClienteNfse['emitir']>>;
    try {
      resultado = await cliente.emitir({
        emitente: {
          cnpj: config.emitente.cnpj,
          codMunicipio: config.emitente.codMunicipio,
          regime: {
            opSimpNac: OpcaoSimplesNacional.MeEpp,
            regApTribSN: RegimeApuracaoSimplesNacional.FederalEMunicipalPeloSN,
            regEspTrib: RegimeEspecialTributacao.Nenhum,
          },
        },
        serie: SERIE,
        dCompet: dCompet(c),
        servico: { ...config.servico },
        valores: { vServ: valor, pTotTribSN: config.percentualTributosSN },
        tomador: { documento: { CNPJ: config.tomador.cnpj }, nome: config.tomador.nome },
      });
    } catch (e) {
      if (e instanceof UnreadableAuthorizedNfseError) {
        await registrarIlegivel(c, valor, e);
        return {
          status: 'autorizada-ilegivel',
          chaveAcesso: e.chaveAcesso,
          mensagem: 'A SEFIN autorizou a nota, mas a resposta veio ilegível. Não emita de novo.',
        };
      }
      if (e instanceof ReceitaRejectionError) throw new Error(explicarRejeicao(e));
      throw e;
    }

    if (resultado.status === 'retry_pending') {
      await retryStore.save(resultado.pending);
      await registro.salvarPendente(resultado.pending.id, { competencia: c, valor });
      return {
        status: 'pendente',
        mensagem: `A SEFIN não respondeu (${resultado.error.message}). A DPS ficou guardada para reenvio.`,
      };
    }

    const { chaveAcesso, pdfPath } = await registrarAutorizada(c, valor, resultado.nfse);
    return { status: 'emitida', chaveAcesso, pdfPath };
  }

  return { previa, emitir, listar };
}
