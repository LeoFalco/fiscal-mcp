import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  isPendingEmission,
  isPendingEventoCancelamento,
  type JustificativaCancelamento,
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
  TipoEvento,
  UnreadableAuthorizedNfseError,
} from 'open-nfse';
import {
  type Competencia,
  competenciaDeData,
  formatarCompetencia,
  mesesAnteriores,
  mesmaCompetencia,
  nomeDoPdf,
} from '../competencia.js';
import {
  adicionarCliente,
  type ClienteNovo,
  type ClienteResolvido,
  type Config,
  resolverCliente,
} from '../config.js';
import type { ContadorDps, NotaRegistrada, Registro } from '../estado.js';
import { type CalculoDas, calcularDas, calcularRbt12 } from '../simples.js';
import { comTrava } from '../trava.js';
import {
  cnpjDaChave,
  competenciaDaChave,
  dadosDaDps,
  numeroDaChave,
  numeroDaDps,
} from './chave.js';

export type ClienteNfse = Pick<
  NfseClient<'nt009'>,
  'emitir' | 'fetchByNsu' | 'replayPendingEvents' | 'gerarDanfse' | 'cancelar' | 'fetchByChave'
>;

export type Previa = {
  ambiente: Config['ambiente'];
  competencia: Competencia;
  cliente: string;
  tomador: { cnpj: string; nome: string };
  valor: number;
  servico: string;
  /** Tributos do Simples na nota, em %: a alíquota efetiva do mês ou o percentual fixo do config. */
  percentualTributos: number;
  avisoPercentual?: string;
  existentes: NotaRegistrada[];
};

export type OpcoesEmissao = {
  cliente?: string;
  valor?: number;
  mesmoAssim?: boolean;
  /** O percentual mostrado ao usuário: se o recalculado sob a trava divergir, não emite. */
  percentualEsperado?: number;
};

export type Emitida =
  | { status: 'emitida'; chaveAcesso: string; pdfPath: string | null; aviso?: string }
  | { status: 'pendente'; mensagem: string }
  | { status: 'autorizada-ilegivel'; chaveAcesso: string; mensagem: string };

export type Cancelamento = { status: 'cancelada' } | { status: 'pendente'; mensagem: string };

/** Eventos do ADN que tiram a nota de circulação. */
const EVENTOS_DE_CANCELAMENTO = new Set<TipoEvento | null>([
  TipoEvento.Cancelamento,
  TipoEvento.CancelamentoPorSubstituicao,
  TipoEvento.CancelamentoDeferidoAnaliseFiscal,
  TipoEvento.CancelamentoPorOficio,
]);

const DIA_MS = 86_400_000;

export type ServicoNfse = ReturnType<typeof criarServicoNfse>;

/** Série das DPS emitidas pela API, separada da numeração do Emissor web. */
const SERIE = '900';

export function criarServicoNfse(deps: {
  cliente: ClienteNfse;
  config: Config;
  registro: Registro;
  retryStore: RetryStore;
  dpsCounter: ContadorDps;
  agora: () => Date;
  validadeCertificado: () => Promise<Date>;
  caminhoConfig: string;
}) {
  const {
    cliente,
    config,
    registro,
    retryStore,
    dpsCounter,
    agora,
    validadeCertificado,
    caminhoConfig,
  } = deps;
  const trava = join(config.pastaEstado, 'emitir.lock');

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
        // O ADN também distribui notas em que o CNPJ é só tomador: filtra pela chave antes de ler o XML.
        if (
          doc.tipoDocumento === TipoDocumento.Evento &&
          EVENTOS_DE_CANCELAMENTO.has(doc.tipoEvento)
        ) {
          // A lib não garante que a chave do documento de evento seja a da nota: o chNFSe do XML é.
          const alvo =
            /<chNFSe>([^<]{50})<\/chNFSe>/.exec(doc.xmlDocumento)?.[1] ?? doc.chaveAcesso;
          // Cancelada pelo portal, por substituição ou pelo município: deixa de bloquear a competência.
          if (cnpjDaChave(alvo) === config.emitente.cnpj) {
            await registro.atualizar(alvo, { situacao: 'cancelada', pdfPath: null });
          }
          continue;
        }
        if (cnpjDaChave(doc.chaveAcesso) !== config.emitente.cnpj) continue;
        if (doc.tipoDocumento !== TipoDocumento.Nfse) continue;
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
        // Contador novo (outra máquina, pasta trocada) recomeçaria em 1 e a SEFIN recusa nDPS já usado.
        const dps = numeroDaDps(doc.xmlDocumento);
        if (dps) {
          await dpsCounter.garantirMinimo(
            { emitenteCnpj: config.emitente.cnpj, serie: dps.serie },
            dps.nDPS,
          );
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
    return { notas, total: somar(notas) };
  }

  /** Nota ilegível não diz o tomador: conta para todos, do lado seguro. */
  async function existentes(c: Competencia, cnpj: string): Promise<NotaRegistrada[]> {
    const { notas } = await listar(c);
    return notas.filter(
      (n) => n.situacao !== 'cancelada' && (n.tomadorCnpj === cnpj || n.tomadorCnpj === null),
    );
  }

  function apelidoDoCnpj(cnpj: string | null): string {
    const achado = Object.entries(config.clientes).find(([, cl]) => cl.cnpj === cnpj);
    return achado?.[0] || cnpj || 'tomador sem CNPJ';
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
      return { chaveAcesso, pdfPath: await gerarPdf(chaveAcesso, nfse, c, tomadorCnpj) };
    } catch (e) {
      return {
        chaveAcesso,
        pdfPath: null,
        aviso: `A nota foi autorizada, mas não consegui gravar o XML ou o PDF: ${(e as Error).message}`,
      };
    }
  }

  async function gerarPdf(
    chaveAcesso: string,
    nfse: NFSe,
    c: Competencia,
    tomadorCnpj: string | null,
    situacao?: 'cancelada',
  ): Promise<string> {
    const nome = nomeDoPdf(config.nomePdf, {
      numero: numeroDaChave(chaveAcesso),
      cliente: apelidoDoCnpj(tomadorCnpj),
      competencia: c,
    });
    const pdfPath = caminhoLivre(config.pastaSaida, nome);
    await gravar(pdfPath, await cliente.gerarDanfse(nfse, situacao ? { situacao } : undefined));
    await registro.atualizar(chaveAcesso, { pdfPath });
    return pdfPath;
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
    const pendentes = await retryStore.list();
    const antes = new Map(pendentes.map((p) => [p.id, dadosDaDps(p.xmlAssinado)]));
    const cancelamentos = new Map(
      pendentes.filter(isPendingEventoCancelamento).map((p) => [p.id, p.chaveNfse]),
    );
    for (const item of await cliente.replayPendingEvents(retryStore)) {
      const chaveCancelada = cancelamentos.get(item.id);
      if (item.status === 'success' && chaveCancelada) {
        await registro.atualizar(chaveCancelada, { situacao: 'cancelada', pdfPath: null });
      } else if (item.status === 'success_emission') {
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
    const v = valor ?? cli.valorPadrao;
    const jaExistentes = await existentes(c, cli.cnpj);
    const tributos = await percentualTributos(c, v);
    return {
      ambiente: config.ambiente,
      competencia: c,
      cliente: cli.apelido,
      tomador: { cnpj: cli.cnpj, nome: cli.nome },
      valor: v,
      servico: `${cli.servico.cTribNac} / NBS ${cli.servico.cNBS}: ${cli.servico.descricao}`,
      percentualTributos: tributos.valor,
      ...(tributos.aviso ? { avisoPercentual: tributos.aviso } : {}),
      existentes: jaExistentes,
    };
  }

  async function emitir(c: Competencia, opcoes: OpcoesEmissao = {}): Promise<Emitida> {
    const cli = resolverCliente(config, opcoes.cliente);
    const valor = opcoes.valor ?? cli.valorPadrao;
    return comTrava(trava, () =>
      emitirSemTrava(c, cli, valor, opcoes.mesmoAssim === true, opcoes.percentualEsperado),
    );
  }

  async function emitirSemTrava(
    c: Competencia,
    cli: ClienteResolvido,
    valor: number,
    mesmoAssim: boolean,
    percentualEsperado?: number,
  ): Promise<Emitida> {
    const rotulo = formatarCompetencia(c);
    await reprocessarPendentes();
    if ((await retryStore.list()).some(isPendingEmission)) {
      throw new Error(
        `Há uma emissão pendente para ${rotulo} (falha de rede ou limite da SEFIN). ` +
          'Tente de novo em alguns minutos: o MCP reenvia a mesma DPS antes de qualquer nova.',
      );
    }
    // Sincroniza o ADN mesmo com mesmoAssim: o contador de nDPS se acerta por ele.
    const jaExistentes = await existentes(c, cli.cnpj);
    if (!mesmoAssim && jaExistentes.length > 0) {
      throw new Error(
        `Já existe NFS-e da competência ${rotulo} para ${cli.cnpj} (${cli.apelido}). ` +
          'Se a segunda nota é intencional, chame de novo com mesmoAssim: true.',
      );
    }

    const pTotTribSN = (await percentualTributos(c, valor)).valor;
    if (percentualEsperado !== undefined && pTotTribSN !== percentualEsperado) {
      throw new Error(
        `Os tributos do Simples na nota mudaram de ${percentualEsperado}% para ${pTotTribSN}% desde a ` +
          'prévia (chegou nota nova do ADN). Nada foi transmitido: confira e chame de novo.',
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
        valores: { vServ: valor, pTotTribSN },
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

  /** Nota do emitente pela chave: procura no registro e, se faltar, no ADN. */
  async function notaDoEmitente(chave: string): Promise<NotaRegistrada> {
    if (chave.length !== 50) {
      throw new Error(`Chave de acesso inválida: "${chave}". São 50 caracteres.`);
    }
    if (cnpjDaChave(chave) !== config.emitente.cnpj) {
      throw new Error(`A nota ${chave} não foi emitida por ${config.emitente.cnpj}.`);
    }
    let nota = await registro.buscar(chave);
    if (!nota) {
      await sincronizarAdn();
      nota = await registro.buscar(chave);
    }
    if (!nota) throw new Error(`Não achei a nota ${chave} no registro nem no ADN.`);
    return nota;
  }

  async function cancelar(
    chave: string,
    cMotivo: JustificativaCancelamento,
    xMotivo: string,
  ): Promise<Cancelamento> {
    return comTrava(trava, async () => {
      await reprocessarPendentes();
      await sincronizarAdn();
      const nota = await notaDoEmitente(chave);
      if (nota.situacao === 'cancelada') throw new Error(`A nota ${chave} já está cancelada.`);
      const pendente = (await retryStore.list()).some(
        (p) => isPendingEventoCancelamento(p) && p.chaveNfse === chave,
      );
      if (pendente) {
        throw new Error(
          `O cancelamento da nota ${chave} já foi enviado e aguarda resposta da SEFIN. ` +
            'Tente de novo em alguns minutos: o MCP reenvia o mesmo pedido.',
        );
      }
      let r: Awaited<ReturnType<ClienteNfse['cancelar']>>;
      try {
        r = await cliente.cancelar({
          chaveAcesso: chave,
          autor: { CNPJ: config.emitente.cnpj },
          cMotivo,
          xMotivo,
          // Mesmo atraso do dhEmi: a SEFIN de produção recusa horário no futuro dela.
          dhEvento: new Date(agora().getTime() - 60_000),
          retryStore,
        });
      } catch (e) {
        if (e instanceof ReceitaRejectionError) throw new Error(explicarRejeicao(e));
        throw e;
      }
      if (r.status === 'retry_pending') {
        await retryStore.save(r.pending);
        return {
          status: 'pendente',
          mensagem: `A SEFIN não respondeu (${r.error.message}). O pedido de cancelamento ficou guardado para reenvio.`,
        };
      }
      // O PDF de antes não tem a marca d'água: o baixar gera outro.
      await registro.atualizar(chave, { situacao: 'cancelada', pdfPath: null });
      const xmlEvento = join(config.pastaEstado, 'xml', `${chave}-cancelamento.xml`);
      await gravar(xmlEvento, r.evento.xmlEvento).catch(() => undefined);
      return { status: 'cancelada' };
    });
  }

  /** PDF da nota: o que já está no disco ou um novo, gerado do XML que a SEFIN devolve. */
  async function baixar(chave: string): Promise<{ pdfPath: string; nota: NotaRegistrada }> {
    // Sincroniza antes: um cancelamento feito no portal zera o pdfPath de antes da marca d'água.
    await sincronizarAdn();
    const nota = await notaDoEmitente(chave);
    const cancelada = nota.situacao === 'cancelada';
    // Cancelar zera o pdfPath: PDF guardado de nota cancelada já saiu com a marca d'água.
    if (nota.pdfPath && existsSync(nota.pdfPath)) {
      return { pdfPath: nota.pdfPath, nota };
    }
    const { xmlNfse, nfse } = await cliente.fetchByChave(chave);
    await gravar(nota.xmlPath, xmlNfse);
    const pdfPath = await gerarPdf(
      chave,
      nfse,
      nota.competencia,
      nota.tomadorCnpj,
      cancelada ? 'cancelada' : undefined,
    );
    return { pdfPath, nota };
  }

  /**
   * Receita de cada um dos 12 meses antes de c, do mais antigo ao mais recente, e a do próprio c;
   * se o histórico pode estar incompleto e se há nota ilegível sem valor nesses 13 meses.
   */
  async function receitas(c: Competencia) {
    const todas = await registro.todas();
    const validas = todas.filter((n) => n.situacao !== 'cancelada');
    const doMes = (m: Competencia) =>
      somar(validas.filter((n) => mesmaCompetencia(n.competencia, m)));
    const meses = mesesAnteriores(c);
    const indice = (m: Competencia) => m.ano * 12 + m.mes;
    const inicioJanela = indice(meses[0] ?? c);
    // Sem nota no primeiro mês da janela ou antes, meses sem nota podem ser só falta de histórico.
    const incompleto = !todas.some((n) => indice(n.competencia) <= inicioJanela);
    const ilegivelSemValor = validas.some(
      (n) =>
        n.situacao === 'autorizada-ilegivel' &&
        n.valor === 0 &&
        indice(n.competencia) >= inicioJanela &&
        indice(n.competencia) <= indice(c),
    );
    return { anteriores: meses.map(doMes), mes: doMes(c), incompleto, ilegivelSemValor };
  }

  /** DAS estimado de c pelo perfil do Simples; extra soma à receita do mês uma nota ainda não emitida. */
  async function calcularDasDoMes(
    c: Competencia,
    extra = 0,
  ): Promise<CalculoDas & { receitaMes: number; receitasAnteriores: number[]; aviso?: string }> {
    if (!config.simples) {
      throw new Error(
        'Falta o perfil do Simples no config (anexo e folha). Configure com configurar_empresa.',
      );
    }
    const r = await receitas(c);
    const receitaMes = r.mes + extra;
    const avisos = [
      r.incompleto && !config.simples.inicioAtividade
        ? 'Não há nota de 12 meses atrás no registro: o RBT12 pode estar subestimado. Se a ' +
          'empresa tem menos de 1 ano, informe simples.inicioAtividade no config.'
        : '',
      r.ilegivelSemValor
        ? 'Há NFS-e ilegível sem valor no período: a receita e o DAS podem estar subestimados. ' +
          'Confira no portal.'
        : '',
    ].filter(Boolean);
    return {
      ...calcularDas({
        pa: c,
        receitaMes,
        receitasAnteriores: r.anteriores,
        perfil: config.simples,
      }),
      receitaMes,
      receitasAnteriores: r.anteriores,
      ...(avisos.length ? { aviso: avisos.join(' ') } : {}),
    };
  }

  /** Chamado depois de sincronizar o ADN, que existentes já faz. */
  async function percentualTributos(
    c: Competencia,
    valor: number,
  ): Promise<{ valor: number; aviso?: string }> {
    if (!config.simples) {
      if (config.percentualTributosSN === undefined) {
        throw new Error('Falta o perfil do Simples ou o percentualTributosSN no config.');
      }
      return { valor: config.percentualTributosSN };
    }
    const { aliquotaEfetiva, aviso } = await calcularDasDoMes(c, valor);
    return { valor: Math.round(aliquotaEfetiva * 10_000) / 100, ...(aviso ? { aviso } : {}) };
  }

  async function faturamento(c: Competencia) {
    await sincronizarAdn();
    const validas = (await registro.todas()).filter((n) => n.situacao !== 'cancelada');
    const r = await receitas(c);
    const meses = mesesAnteriores(c).map((competencia, i) => ({
      competencia,
      total: r.anteriores[i] ?? 0,
    }));
    const naJanela = (n: NotaRegistrada) =>
      meses.some((m) => mesmaCompetencia(m.competencia, n.competencia));
    // O mesmo RBT12 do DAS; antes do início de atividade, a soma simples.
    const rbt12 =
      (config.simples
        ? calcularRbt12({
            pa: c,
            receitaMes: r.mes,
            receitasAnteriores: r.anteriores,
            inicioAtividade: config.simples.inicioAtividade,
          })
        : undefined) ?? meses.reduce((s, m) => s + m.total, 0);
    return {
      meses,
      rbt12,
      ilegiveis: validas.filter((n) => n.situacao === 'autorizada-ilegivel' && naJanela(n)).length,
      ano: somar(validas.filter((n) => n.competencia.ano === c.ano && n.competencia.mes <= c.mes)),
    };
  }

  async function avisoCertificado(): Promise<string | undefined> {
    const validade = await validadeCertificado();
    const dias = Math.ceil((validade.getTime() - agora().getTime()) / DIA_MS);
    const data = validade.toLocaleDateString('pt-BR');
    if (dias <= 0) {
      return `O certificado venceu em ${data}: a SEFIN recusa o que ele assina. Renove e troque o arquivo.`;
    }
    if (dias <= 30) {
      return (
        `O certificado vence em ${dias} ${dias === 1 ? 'dia' : 'dias'} (${data}). ` +
        'Renove antes e só troque o arquivo sem DPS pendente.'
      );
    }
    return undefined;
  }

  const cadastrarCliente = (apelido: string, novo: ClienteNovo) =>
    adicionarCliente(caminhoConfig, config, apelido, novo);

  return {
    ambiente: config.ambiente,
    previa,
    emitir,
    listar,
    nomeDoTomador,
    nota: notaDoEmitente,
    cancelar,
    baixar,
    faturamento,
    /** Sob a trava e sem DPS pendente: uma nota em reenvio ficaria fora da receita declarada. */
    calcularDas: (c: Competencia) =>
      comTrava(trava, async () => {
        await reprocessarPendentes();
        if ((await retryStore.list()).some(isPendingEmission)) {
          throw new Error(
            'Há NFS-e pendente de reenvio à SEFIN: a receita do mês ainda não é certa. Tente de novo em alguns minutos.',
          );
        }
        await sincronizarAdn();
        return calcularDasDoMes(c);
      }),
    avisoCertificado,
    cadastrarCliente,
  };
}

/** Cancelada não é receita. */
function somar(notas: NotaRegistrada[]): number {
  return notas.reduce((s, n) => s + (n.situacao === 'cancelada' ? 0 : n.valor), 0);
}

/** Caminho em pasta com o nome dado, ou com (2), (3)... se já existir: não sobrescreve PDF antigo. */
export function caminhoLivre(pasta: string, nome: string): string {
  const ext = extname(nome);
  const base = nome.slice(0, nome.length - ext.length);
  for (let i = 1; ; i++) {
    const p = join(pasta, i === 1 ? nome : `${base} (${i})${ext}`);
    if (!existsSync(p)) return p;
  }
}

function explicarRejeicao(e: ReceitaRejectionError): string {
  const complemento = e.complemento ? ` (${e.complemento})` : '';
  return `Rejeitada pela SEFIN [${e.codigo}]: ${e.descricao}${complemento}`;
}
