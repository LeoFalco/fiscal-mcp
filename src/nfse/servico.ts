import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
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
  StatusDistribuicao,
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
import { type ClienteResolvido, type Config, resolverCliente } from '../config.js';
import type { NotaRegistrada, Registro } from '../estado.js';
import { comTrava } from '../trava.js';
import { cnpjDaChave, competenciaDaChave, dadosDaDps, numeroDaChave } from './chave.js';
import { explicarRejeicao } from './mensagens.js';

export type ClienteNfse = Pick<
  NfseClient<'nt009'>,
  'emitir' | 'fetchByNsu' | 'replayPendingEvents' | 'gerarDanfse'
>;

export type Previa = {
  ambiente: Config['ambiente'];
  competencia: Competencia;
  cliente: string;
  tomador: { cnpj: string; nome: string };
  valor: number;
  servico: string;
  existentes: NotaRegistrada[];
};

export type OpcoesEmissao = { cliente?: string; valor?: number; mesmoAssim?: boolean };

export type Emitida =
  | { status: 'emitida'; chaveAcesso: string; pdfPath: string | null; aviso?: string }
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
  } {
    const inf = nfse.infNFSe.DPS.infDPS;
    const d = inf.dCompet;
    const toma = inf.toma?.identificador;
    return {
      // parseNfseXml devolve meia-noite de Brasília; o index fixa esse fuso (src/fuso.ts).
      competencia: competenciaDeData(d),
      tomadorCnpj: toma && 'CNPJ' in toma ? toma.CNPJ : '',
      valor: inf.valores.vServPrest.vServ,
    };
  }

  /** Traz do ADN as notas novas do emitente para o registro local. */
  async function sincronizarAdn(): Promise<void> {
    let ultimoNsu = await registro.ultimoNsu();
    for (;;) {
      // Sem cnpjConsulta o ADN deduz o contribuinte pelo certificado e, com e-CNPJ de MEI, rejeita sem motivo.
      const r = await cliente.fetchByNsu({ ultimoNsu, cnpjConsulta: config.emitente.cnpj });
      if (r.status === StatusDistribuicao.Rejeicao) {
        const motivos = r.erros.map((e) => `${e.codigo ?? ''} ${e.descricao ?? ''}`.trim());
        throw new Error(
          `O ADN recusou a consulta das notas (${motivos.join('; ') || 'sem motivo'}). ` +
            'Sem ela não dá para garantir que a competência ainda não tem nota.',
        );
      }
      for (const doc of r.documentos) {
        if (doc.tipoDocumento !== TipoDocumento.Nfse) continue;
        // O ADN também distribui notas em que o CNPJ é só tomador: filtra pela chave antes de ler o XML.
        if (cnpjDaChave(doc.chaveAcesso) !== config.emitente.cnpj) continue;
        const xmlPath = join(config.pastaEstado, 'xml', `${doc.chaveAcesso}.xml`);
        let nota: NotaRegistrada;
        try {
          const dados = dadosDaNota(parseNfseXml(doc.xmlDocumento));
          nota = {
            chaveAcesso: doc.chaveAcesso,
            competencia: dados.competencia,
            tomadorCnpj: dados.tomadorCnpj,
            valor: dados.valor,
            xmlPath,
            pdfPath: null,
            origem: 'adn',
            situacao: 'autorizada',
          };
        } catch {
          // O AAMM da chave é o mês da emissão, não o da competência: só vale sem a DPS legível.
          const dps = dadosDaDps(doc.xmlDocumento);
          nota = {
            chaveAcesso: doc.chaveAcesso,
            competencia: dps?.competencia ?? competenciaDaChave(doc.chaveAcesso),
            tomadorCnpj: dps?.tomadorCnpj ?? null,
            valor: dps?.valor ?? 0,
            xmlPath,
            pdfPath: null,
            origem: 'adn',
            situacao: 'autorizada-ilegivel',
          };
        }
        await registro.adicionar(nota);
        await gravar(xmlPath, doc.xmlDocumento).catch(() => undefined);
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

  async function listar(c: Competencia, apelido?: string) {
    await sincronizarAdn();
    const cnpj = apelido === undefined ? undefined : resolverCliente(config, apelido).cnpj;
    const notas = (await registro.listar(c)).filter(
      (n) => cnpj === undefined || n.tomadorCnpj === cnpj || n.tomadorCnpj === null,
    );
    return { notas, total: notas.reduce((s, n) => s + n.valor, 0) };
  }

  /** Nota ilegível não diz o tomador: conta para todos, do lado seguro. */
  async function existentes(c: Competencia, cnpj: string): Promise<NotaRegistrada[]> {
    const { notas } = await listar(c);
    return notas.filter((n) => n.tomadorCnpj === cnpj || n.tomadorCnpj === null);
  }

  function apelidoDoCnpj(cnpj: string | null): string {
    const achado = Object.entries(config.clientes).find(([, cl]) => cl.cnpj === cnpj);
    return achado?.[0] || cnpj || 'tomador sem CNPJ';
  }

  function caminhoLivre(nome: string): string {
    const ext = extname(nome);
    const base = nome.slice(0, nome.length - ext.length);
    for (let i = 1; ; i++) {
      const p = join(config.pastaSaida, i === 1 ? nome : `${base} (${i})${ext}`);
      if (!existsSync(p)) return p;
    }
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

  /**
   * Registra a nota antes de tocar no disco: falha ao gravar XML ou PDF não pode deixar uma nota
   * autorizada fora do registro, senão a próxima chamada emite outra.
   */
  async function registrarAutorizada(
    c: Competencia,
    valor: number,
    tomadorCnpj: string,
    emissao: { chaveAcesso: string; xmlNfse: string; nfse: NFSe },
  ): Promise<{ chaveAcesso: string; pdfPath: string | null; aviso?: string }> {
    const { chaveAcesso, xmlNfse, nfse } = emissao;
    const xmlPath = join(config.pastaEstado, 'xml', `${chaveAcesso}.xml`);
    await registro.adicionar({
      chaveAcesso,
      competencia: c,
      tomadorCnpj,
      valor,
      xmlPath,
      pdfPath: null,
      origem: 'mcp',
      situacao: 'autorizada',
    });
    try {
      await gravar(xmlPath, xmlNfse);
      const nome = nomeDoPdf(config.nomePdf, {
        numero: numeroDaChave(chaveAcesso),
        cliente: apelidoDoCnpj(tomadorCnpj),
        competencia: c,
      });
      const pdfPath = caminhoLivre(nome);
      await gravar(pdfPath, await cliente.gerarDanfse(nfse));
      await registro.definirPdf(chaveAcesso, pdfPath);
      return { chaveAcesso, pdfPath };
    } catch (e) {
      return {
        chaveAcesso,
        pdfPath: null,
        aviso: `A nota foi autorizada, mas não consegui gravar o XML ou o PDF: ${(e as Error).message}`,
      };
    }
  }

  async function registrarIlegivel(
    c: Competencia,
    valor: number,
    tomadorCnpj: string | null,
    e: UnreadableAuthorizedNfseError,
  ) {
    const xmlPath = join(config.pastaEstado, 'xml', `${e.chaveAcesso}.xml`);
    await registro.adicionar({
      chaveAcesso: e.chaveAcesso,
      competencia: c,
      tomadorCnpj,
      valor,
      xmlPath,
      pdfPath: null,
      origem: 'mcp',
      situacao: 'autorizada-ilegivel',
    });
    if (e.xmlNfse) await gravar(xmlPath, e.xmlNfse).catch(() => undefined);
  }

  /** Reenvia as DPS pendentes e registra as que a SEFIN autorizou nesse meio-tempo. */
  async function reprocessarPendentes(): Promise<void> {
    // A lib apaga do store o que resolve; os dados da DPS precisam ser lidos antes.
    const antes = new Map((await retryStore.list()).map((p) => [p.id, dadosDaDps(p.xmlAssinado)]));
    for (const item of await cliente.replayPendingEvents(retryStore)) {
      if (item.status === 'success_emission') {
        const nfse = item.emission.nfse as NFSe;
        const dados = dadosDaNota(nfse);
        await registrarAutorizada(dados.competencia, dados.valor, dados.tomadorCnpj, {
          ...item.emission,
          nfse,
        });
      } else if (item.status === 'success_emission_unreadable') {
        const dps = antes.get(item.id);
        await registrarIlegivel(
          dps?.competencia ?? competenciaDaChave(item.error.chaveAcesso),
          dps?.valor ?? 0,
          dps?.tomadorCnpj ?? null,
          item.error,
        );
      }
    }
  }

  async function previa(c: Competencia, apelido?: string, valor?: number): Promise<Previa> {
    const cli = resolverCliente(config, apelido);
    return {
      ambiente: config.ambiente,
      competencia: c,
      cliente: cli.apelido,
      tomador: { cnpj: cli.cnpj, nome: cli.nome },
      valor: valor ?? cli.valorPadrao,
      servico: `${cli.servico.cTribNac} / NBS ${cli.servico.cNBS}: ${cli.servico.descricao}`,
      existentes: await existentes(c, cli.cnpj),
    };
  }

  async function emitir(c: Competencia, opcoes: OpcoesEmissao = {}): Promise<Emitida> {
    const cli = resolverCliente(config, opcoes.cliente);
    const valor = opcoes.valor ?? cli.valorPadrao;
    return comTrava(join(config.pastaEstado, 'emitir.lock'), () =>
      emitirSemTrava(c, cli, valor, opcoes.mesmoAssim === true),
    );
  }

  async function emitirSemTrava(
    c: Competencia,
    cli: ClienteResolvido,
    valor: number,
    mesmoAssim: boolean,
  ): Promise<Emitida> {
    const rotulo = formatarCompetencia(c);
    await reprocessarPendentes();
    if ((await retryStore.list()).some(isPendingEmission)) {
      throw new Error(
        `Há uma emissão pendente para ${rotulo} (falha de rede ou limite da SEFIN). ` +
          'Tente de novo em alguns minutos: o MCP reenvia a mesma DPS antes de qualquer nova.',
      );
    }
    if (!mesmoAssim && (await existentes(c, cli.cnpj)).length > 0) {
      throw new Error(
        `Já existe NFS-e da competência ${rotulo} para ${cli.cnpj} (${cli.apelido}). ` +
          'Se a segunda nota é intencional, chame de novo com mesmoAssim: true.',
      );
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
        // A SEFIN de produção roda segundos atrás e recusa dhEmi no futuro dela (E0008).
        // shortcut: no 1º minuto do dia o dhEmi cai na véspera do dCompet; emitir de madrugada é improvável.
        dhEmi: new Date(agora().getTime() - 60_000),
        dCompet: dCompet(c),
        servico: { ...cli.servico },
        valores: { vServ: valor, pTotTribSN: config.percentualTributosSN },
        tomador: { documento: { CNPJ: cli.cnpj }, nome: cli.nome },
      });
    } catch (e) {
      if (e instanceof UnreadableAuthorizedNfseError) {
        await registrarIlegivel(c, valor, cli.cnpj, e);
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
      // A lib real já gravou no store; o save idempotente cobre clientes que não gravam (o fake).
      await retryStore.save(resultado.pending);
      return {
        status: 'pendente',
        mensagem: `A SEFIN não respondeu (${resultado.error.message}). A DPS ficou guardada para reenvio.`,
      };
    }

    return {
      status: 'emitida',
      ...(await registrarAutorizada(c, valor, cli.cnpj, resultado.nfse)),
    };
  }

  /** Apelido do cliente com o CNPJ, ou só o CNPJ quando não é cliente do config. */
  function nomeDoTomador(cnpj: string | null): string {
    if (cnpj === null) return 'tomador desconhecido (nota ilegível)';
    if (cnpj === '') return 'tomador sem CNPJ';
    const apelido = apelidoDoCnpj(cnpj);
    return apelido === cnpj ? cnpj : `${apelido} (${cnpj})`;
  }

  return { previa, emitir, listar, nomeDoTomador };
}
