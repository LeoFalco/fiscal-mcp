import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { JustificativaCancelamento } from 'open-nfse';
import { z } from 'zod';
import { type ConsultarCnpj, consultarBrasilApi, type DadosCnpj } from './cnpj.js';
import {
  type Competencia,
  competenciaDeData,
  formatarCompetencia,
  mesAnterior,
  parseCompetencia,
} from './competencia.js';
import {
  AMBIENTES,
  type CamposEmpresa,
  type ClienteNovo,
  type Config,
  ConfigInvalida,
} from './config.js';
import type { ServicoDas } from './das.js';
import { numeroDaChave } from './nfse/chave.js';
import type { Previa, ServicoNfse } from './nfse/servico.js';
import { ONDE_GUARDAR_SENHA } from './segredos.js';
import { ANEXOS, type Anexo, folhaMinimaParaAnexoIII, TETO_SIMPLES } from './simples.js';

const { version: versao } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

const reais = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');

const NOMES_AMBIENTE = {
  producao: 'Produção (nota com validade fiscal)',
  'producao-restrita': 'Produção restrita (teste, sem validade)',
};

/** Título e linhas da prévia da nota. */
function resumo(p: Previa): { titulo: string; linhas: string[] } {
  const titulo = `NFS-e de ${formatarCompetencia(p.competencia)} para ${p.cliente}`;
  const linhas = [
    `Ambiente: ${NOMES_AMBIENTE[p.ambiente]}`,
    `Tomador: ${p.tomador.nome} (${p.tomador.cnpj})`,
    `Serviço: ${p.servico}`,
    `Valor: ${reais(p.valor)}`,
    `Tributos do Simples na nota: ${percentual(p.percentualTributos)}`,
    ...(p.avisoPercentual ? [`Atenção: ${p.avisoPercentual}`] : []),
  ];
  for (const n of p.existentes) {
    const quem = n.tomadorCnpj ? '' : ' (ilegível, tomador desconhecido)';
    linhas.push(`Atenção: já existe nota nesta competência${quem}, chave ${n.chaveAcesso}.`);
  }
  return { titulo, linhas };
}

const MOTIVOS = {
  'erro-emissao': JustificativaCancelamento.ErroEmissao,
  'servico-nao-prestado': JustificativaCancelamento.ServicoNaoPrestado,
  outros: JustificativaCancelamento.Outros,
} as const;

const percentual = (v: number) =>
  `${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;

export type Servicos = ServicoNfse & {
  das?: ServicoDas;
  avisoCertificado: () => Promise<string | undefined>;
};

/** Operações no arquivo de config; quem as fornece remonta os serviços depois. */
export type Configuracao = {
  configurarEmpresa: (campos: CamposEmpresa) => Promise<Config>;
  cadastrarCliente: (apelido: string, novo: ClienteNovo) => Promise<void>;
};

const chave = z.string().describe('Chave de acesso da NFS-e (50 dígitos)');

type Resposta = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function responder(fazer: () => Promise<string>): Promise<Resposta> {
  try {
    return { content: [{ type: 'text', text: await fazer() }] };
  } catch (e) {
    return { content: [{ type: 'text', text: (e as Error).message }], isError: true };
  }
}

/**
 * servicos é chamado a cada ferramenta: sem config ele lança, e o MCP sobe mesmo assim para o
 * onboarding acontecer pela conversa (configurar_empresa).
 */
export function criarServidor(deps: {
  servicos: () => Servicos;
  configuracao: Configuracao;
  agora?: () => Date;
  consultarCnpj?: ConsultarCnpj;
}): McpServer {
  const {
    servicos: servico,
    configuracao,
    agora = () => new Date(),
    consultarCnpj = consultarBrasilApi,
  } = deps;
  const servidor = new McpServer({ name: 'fiscal-mcp', version: versao });
  const das = () => {
    const d = servico().das;
    if (!d) {
      throw new Error(
        'Falta configurar a Integra Contador (integraContador) e o perfil do Simples no config.',
      );
    }
    return d;
  };
  /** O DAS é do mês fechado: sem competência, o mês anterior. */
  const competenciaDoDas = (texto?: string): Competencia =>
    texto ? parseCompetencia(texto, agora()) : mesAnterior(agora());
  const competencia = (texto?: string) =>
    texto ? parseCompetencia(texto, agora()) : competenciaDeData(agora());
  const comAviso = async (linhas: string[]) => {
    const aviso = await servico().avisoCertificado();
    return [...linhas, ...(aviso ? [`Atenção: ${aviso}`] : [])].join('\n');
  };

  /** A confirmação vem do usuário, não de um parâmetro: quem passa confirmar é o modelo. */
  function exigirConfirmacaoNaTela(): void {
    if (!servidor.server.getClientCapabilities()?.elicitation) {
      throw new Error(
        'Este cliente MCP não pergunta ao usuário (falta suporte a elicitation), e o fiscal-mcp ' +
          'só transmite com a confirmação dele na tela. Nada foi transmitido.',
      );
    }
  }

  async function confirmarNaTela(linhas: string[]): Promise<boolean> {
    exigirConfirmacaoNaTela();
    const decisao = await servidor.server.elicitInput({
      // O Claude Code mostra só as 3 primeiras linhas: o que importa vai nelas.
      message: linhas.join('\n'),
      requestedSchema: { type: 'object', properties: {} },
    });
    return decisao.action === 'accept';
  }

  /**
   * Sem perfil do Simples a nota sai com percentual fixo. O CNPJ, pela BrasilAPI, dá o município e
   * sugere anexo e início de atividade; o formulário vem preenchido e o usuário confirma ou corrige.
   * Quem manda percentualTributosSN na chamada escolheu o fixo.
   */
  async function configurarComSimples(campos: CamposEmpresa): Promise<Config> {
    const configurar = configuracao.configurarEmpresa;
    const consultas = new Map<string, Promise<DadosCnpj>>();
    // Sem a consulta o onboarding segue: o usuário preenche o que faltar.
    const dados = (cnpj: string) => {
      if (!consultas.has(cnpj))
        consultas.set(
          cnpj,
          consultarCnpj(cnpj).catch(() => ({})),
        );
      return consultas.get(cnpj) as Promise<DadosCnpj>;
    };
    const cnpj = campos.emitente?.cnpj;
    if (cnpj && !campos.emitente?.codMunicipio) {
      const { codMunicipio } = await dados(cnpj);
      if (codMunicipio)
        campos = { ...campos, emitente: { ...campos.emitente, cnpj, codMunicipio } };
    }
    const perguntar =
      !campos.simples && campos.percentualTributosSN === undefined && aceitaFormulario();
    let gravado: Config | undefined;
    try {
      gravado = await configurar(campos);
      if (gravado.simples || !perguntar) return gravado;
    } catch (e) {
      // Só o Simples faltando: com outro campo errado, o formulário só atrasaria o erro.
      const soSimples = e instanceof ConfigInvalida && e.campos.every((c) => c === 'simples');
      if (!perguntar || !soSimples) throw e;
    }
    try {
      const doCnpj = await dados(cnpj ?? (gravado as Config).emitente.cnpj);
      const simples = await perguntarSimples(doCnpj, gravado ? await folhaSugerida() : undefined);
      if (simples) return await configurar({ ...campos, simples });
      if (gravado) return gravado;
      throw new Error(
        'Sem o perfil do Simples, informe percentualTributosSN (percentual fixo na nota). Nada foi gravado.',
      );
    } catch (e) {
      if (!gravado) throw e;
      // O resto já foi gravado: o erro do formulário não pode parecer que nada foi salvo.
      throw new Error(
        `Configuração gravada, mas o perfil do Simples não: ${(e as Error).message}. A nota segue com o percentual fixo.`,
      );
    }
  }

  /** A folha do fator R mínimo sobre a média faturada nos 12 meses. Sem notas, nada. */
  async function folhaSugerida(): Promise<number | undefined> {
    try {
      const f = await servico().faturamento(mesAnterior(agora()));
      const meses = f.meses.filter((m) => m.total > 0);
      if (!meses.length) return undefined;
      return folhaMinimaParaAnexoIII(meses.reduce((s, m) => s + m.total, 0) / meses.length);
    } catch {
      return undefined;
    }
  }

  /** elicitation vazio é formulário; cliente só com url não mostra o formulário. */
  function aceitaFormulario(): boolean {
    const e = servidor.server.getClientCapabilities()?.elicitation;
    return Boolean(e && (e.form || !e.url));
  }

  async function perguntarSimples(
    d: DadosCnpj,
    folha: number | undefined,
  ): Promise<CamposEmpresa['simples']> {
    const daReceita = d.razaoSocial
      ? `${d.razaoSocial}, CNAE ${d.cnae ?? '?'}${d.optanteSimples === false ? ': a Receita não mostra opção pelo Simples' : ''}`
      : 'CNPJ não consultado: preencha tudo';
    const r = await servidor.server.elicitInput({
      message:
        'Perfil do Simples: confira o anexo e a folha; dão a alíquota da nota e o DAS.\n' +
        `${daReceita}.\n` +
        (folha !== undefined
          ? 'Folha sugerida: 28% da média faturada, o mínimo para o Anexo III. Ponha o seu pró-labore.'
          : 'Sem o perfil, a nota sai com o percentual fixo do config.'),
      requestedSchema: {
        type: 'object',
        properties: {
          anexo: {
            type: 'string',
            title: 'Anexo',
            oneOf: [
              { const: 'III', title: 'III' },
              { const: 'V', title: 'V (fator R decide entre III e V)' },
            ],
            ...(d.anexo ? { default: d.anexo } : {}),
          },
          folhaMensal: {
            type: 'number',
            title: 'Folha mensal (R$)',
            description: 'Pró-labore mais salários com encargos, por mês',
            minimum: 0,
            ...(folha !== undefined ? { default: folha } : {}),
          },
          inicioAtividade: {
            type: 'string',
            title: 'Início da atividade',
            description: 'AAAA-MM, por exemplo 2025-03; só se a empresa tem menos de 1 ano',
            ...(d.inicioAtividade ? { default: d.inicioAtividade } : {}),
          },
        },
        required: ['anexo', 'folhaMensal'],
      },
    });
    if (r.action !== 'accept' || !r.content) return undefined;
    const { anexo, folhaMensal, inicioAtividade } = r.content as Record<string, string | number>;
    return {
      anexo: anexo as Anexo,
      folhaMensal: Number(folhaMensal),
      ...(inicioAtividade ? { inicioAtividade: String(inicioAtividade) } : {}),
    };
  }

  servidor.registerTool(
    'emitir_nfse',
    {
      description:
        'Emite a NFS-e de um cliente do config no Sistema Nacional NFS-e. Sem confirmar, só mostra a ' +
        'prévia; com confirmar: true, transmite. Recusa se o cliente já tiver nota na competência, ' +
        'a menos que mesmoAssim seja true.',
      inputSchema: {
        cliente: z
          .string()
          .optional()
          .describe('Apelido do cliente no config; obrigatório se houver mais de um'),
        competencia: z.string().optional().describe('MM/AAAA; padrão: mês atual'),
        valor: z
          .number()
          .positive()
          .optional()
          .describe('Valor do serviço em reais; padrão: o valorPadrao do cliente'),
        confirmar: z.boolean().optional().describe('true para emitir de verdade'),
        mesmoAssim: z
          .boolean()
          .optional()
          .describe('true para emitir uma segunda nota ao mesmo cliente na mesma competência'),
      },
    },
    ({ cliente, competencia: texto, valor, confirmar, mesmoAssim }) =>
      responder(async () => {
        const c = competencia(texto);
        if (!confirmar) {
          const p = await servico().previa(c, cliente, valor);
          const { titulo, linhas } = resumo(p);
          return comAviso([
            `Prévia da ${titulo}`,
            ...linhas,
            p.existentes.length > 0 && !mesmoAssim
              ? 'Para emitir outra mesmo assim, chame com confirmar: true e mesmoAssim: true.'
              : 'Para emitir, chame de novo com confirmar: true; o usuário confirma na tela.',
          ]);
        }
        exigirConfirmacaoNaTela();
        // Um serviço só do começo ao fim: configurar_empresa no meio não troca o que foi aceito.
        const s = servico();
        const p = await s.previa(c, cliente, valor);
        if (p.existentes.length > 0 && !mesmoAssim) {
          const { titulo, linhas } = resumo(p);
          throw new Error(
            [
              titulo,
              ...linhas,
              'Se a segunda nota é intencional, chame de novo com mesmoAssim: true.',
            ].join('\n'),
          );
        }
        const segunda = p.existentes.length > 0;
        const aceitou = await confirmarNaTela([
          `Emitir ${segunda ? 'uma SEGUNDA ' : ''}NFS-e de ${reais(p.valor)} para ${p.cliente} em ${formatarCompetencia(p.competencia)}?${segunda ? ' Já existe nota nesta competência.' : ''}`,
          ...resumo(p).linhas,
        ]);
        if (!aceitou) return 'Emissão cancelada pelo usuário. Nada foi transmitido.';
        const r = await s.emitir(c, {
          cliente,
          valor,
          // Só a segunda nota que o usuário viu na tela: uma que chegue depois faz o emitir recusar.
          mesmoAssim: p.existentes.length > 0,
          percentualEsperado: p.percentualTributos,
        });
        if (r.status === 'emitida') {
          const destino = r.pdfPath ? `PDF: ${r.pdfPath}` : (r.aviso ?? 'PDF não gerado.');
          return `NFS-e emitida.\nChave: ${r.chaveAcesso}\n${destino}`;
        }
        if (r.status === 'autorizada-ilegivel') return `${r.mensagem}\nChave: ${r.chaveAcesso}`;
        return r.mensagem;
      }),
  );

  servidor.registerTool(
    'listar_nfse_do_mes',
    {
      description:
        'Lista as NFS-e emitidas numa competência (pelo MCP e pelo portal) e soma a receita.',
      inputSchema: {
        competencia: z.string().describe('MM/AAAA'),
        cliente: z.string().optional().describe('Apelido do cliente; sem ele, lista todas'),
      },
    },
    ({ competencia: texto, cliente }) =>
      responder(async () => {
        const c = competencia(texto);
        const { notas, total } = await servico().listar(c, cliente);
        const cabecalho = `${notas.length} ${notas.length === 1 ? 'nota' : 'notas'} em ${formatarCompetencia(c)}, total ${reais(total)} (sem as canceladas).`;
        return comAviso([
          cabecalho,
          ...notas.map(
            (n) =>
              `- ${reais(n.valor)} para ${servico().nomeDoTomador(n.tomadorCnpj)}, chave ${n.chaveAcesso} (${n.origem}${n.situacao === 'cancelada' ? ', cancelada' : ''}${n.pdfPath ? `, PDF ${n.pdfPath}` : ''})`,
          ),
        ]);
      }),
  );

  servidor.registerTool(
    'cancelar_nfse',
    {
      description:
        'Cancela uma NFS-e do emitente pela chave de acesso (evento 101101). Sem confirmar, só mostra ' +
        'a nota; com confirmar: true, o usuário confirma na tela e o pedido vai à SEFIN. Irreversível. ' +
        'Depois de cancelada, a competência fica livre para emitir a nota certa.',
      inputSchema: {
        chave,
        motivo: z
          .enum(['erro-emissao', 'servico-nao-prestado', 'outros'])
          .describe('Motivo do cancelamento'),
        justificativa: z
          .string()
          .trim()
          .min(15)
          .max(255)
          .describe('Explicação do cancelamento, de 15 a 255 caracteres'),
        confirmar: z.boolean().optional().describe('true para cancelar de verdade'),
      },
    },
    ({ chave: ch, motivo, justificativa, confirmar }) =>
      responder(async () => {
        if (confirmar) exigirConfirmacaoNaTela();
        const s = servico();
        const n = await s.nota(ch);
        const linhas = [
          `Cancelar a NFS-e ${numeroDaChave(ch)} de ${reais(n.valor)} para ${s.nomeDoTomador(n.tomadorCnpj)} em ${formatarCompetencia(n.competencia)}?`,
          `Ambiente: ${NOMES_AMBIENTE[s.ambiente]}`,
          `Motivo: ${motivo}: ${justificativa}`,
          `Chave: ${ch}`,
          'O cancelamento não tem volta.',
        ];
        if (n.situacao === 'cancelada') throw new Error(`A nota ${ch} já está cancelada.`);
        if (!confirmar) {
          return `Prévia do cancelamento:\n${linhas.join('\n')}\nPara cancelar, chame de novo com confirmar: true; o usuário confirma na tela.`;
        }
        if (!(await confirmarNaTela(linhas))) {
          return 'Cancelamento desistido pelo usuário. Nada foi transmitido.';
        }
        const r = await s.cancelar(ch, MOTIVOS[motivo], justificativa);
        return r.status === 'cancelada' ? `NFS-e ${ch} cancelada.` : r.mensagem;
      }),
  );

  servidor.registerTool(
    'baixar_nfse',
    {
      description:
        'Devolve o caminho do PDF (DANFSe) de uma NFS-e do emitente pela chave de acesso. Se o PDF ' +
        'não estiver no disco, busca a nota na SEFIN e gera de novo.',
      inputSchema: { chave },
    },
    ({ chave: ch }) =>
      responder(async () => {
        const { pdfPath, nota } = await servico().baixar(ch);
        const cancelada = nota.situacao === 'cancelada' ? ' (nota cancelada)' : '';
        return `PDF: ${pdfPath}${cancelada}\nXML: ${nota.xmlPath}`;
      }),
  );

  servidor.registerTool(
    'resumo_faturamento',
    {
      description:
        'Receita bruta dos 12 meses anteriores à competência (RBT12, base da alíquota do DAS), mês a ' +
        'mês, e o acumulado do ano frente ao teto do Simples. Não conta notas canceladas.',
      inputSchema: { competencia: z.string().optional().describe('MM/AAAA; padrão: mês atual') },
    },
    ({ competencia: texto }) =>
      responder(async () => {
        const c = competencia(texto);
        const f = await servico().faturamento(c);
        const pct = ((f.ano / TETO_SIMPLES) * 100).toLocaleString('pt-BR', {
          maximumFractionDigits: 1,
        });
        return comAviso([
          `RBT12 para o DAS de ${formatarCompetencia(c)}: ${reais(f.rbt12)}`,
          ...f.meses.map((m) => `- ${formatarCompetencia(m.competencia)}: ${reais(m.total)}`),
          `Acumulado de ${c.ano} até ${formatarCompetencia(c)}: ${reais(f.ano)}, ${pct}% do teto de ${reais(TETO_SIMPLES)}.`,
          ...(f.ilegiveis > 0
            ? [
                `Atenção: ${f.ilegiveis} ${f.ilegiveis === 1 ? 'nota veio ilegível' : 'notas vieram ilegíveis'} do ADN na janela; o valor pode estar errado ou zerado. Confira no portal.`,
              ]
            : []),
        ]);
      }),
  );

  servidor.registerTool(
    'cadastrar_cliente',
    {
      description:
        'Cadastra um tomador (cliente pessoa jurídica) no config, para emitir notas para ele pelo ' +
        'apelido. Não altera cliente que já existe.',
      inputSchema: {
        apelido: z
          .string()
          .regex(
            /^[a-z0-9][\w-]*$/i,
            'letras, números, hífen e sublinhado, começando por letra ou número',
          )
          .describe('Nome curto usado nas chamadas e no nome do PDF, por exemplo acme'),
        cnpj: z
          .string()
          .transform((v) => v.replace(/\D/g, ''))
          .describe('CNPJ do tomador; pontuação é ignorada'),
        nome: z.string().trim().min(1).describe('Razão social do tomador, como vai na nota'),
        valorPadrao: z
          .number()
          .positive()
          .describe('Valor mensal em reais usado quando não informado'),
      },
    },
    ({ apelido, cnpj, nome, valorPadrao }) =>
      responder(async () => {
        await configuracao.cadastrarCliente(apelido, { cnpj, nome, valorPadrao });
        return `Cliente ${apelido} cadastrado: ${nome} (${cnpj}), ${reais(valorPadrao)} por mês, serviço padrão do config.`;
      }),
  );

  servidor.registerTool(
    'configurar_empresa',
    {
      description:
        'Cria ou atualiza o config do fiscal-mcp pela conversa (onboarding): certificado, emitente, ' +
        'serviço, pastas, ambiente, perfil do Simples e Integra Contador. Na primeira vez, mande ' +
        'tudo numa chamada: o config só é gravado se ficar completo e válido. Depois, mande só o ' +
        'que muda. Não recebe a senha do certificado. Clientes ficam com cadastrar_cliente.',
      inputSchema: {
        certificado: z.string().optional().describe('Caminho do .pfx/.p12 (aceita ~)'),
        ambiente: z.enum(AMBIENTES).optional(),
        pastaSaida: z.string().optional().describe('Onde gravar os PDFs (aceita ~)'),
        pastaEstado: z.string().optional().describe('Onde guardar o estado; padrão ~/.local/share'),
        emitente: z
          .object({
            cnpj: z.string().optional().describe('CNPJ da empresa, só dígitos'),
            codMunicipio: z
              .string()
              .optional()
              .describe('Código IBGE do município, 7 dígitos; sem ele, vem do CNPJ pela BrasilAPI'),
          })
          .optional(),
        servico: z
          .object({
            cTribNac: z.string().optional().describe('Código de tributação nacional'),
            cNBS: z.string().optional().describe('Código NBS'),
            descricao: z.string().optional(),
          })
          .optional()
          .describe('Serviço padrão das notas'),
        simples: z
          .object({
            anexo: z.enum(ANEXOS).optional(),
            folhaMensal: z
              .number()
              .min(0)
              .optional()
              .describe('Pró-labore mais salários com encargos por mês, para o fator R'),
            inicioAtividade: z
              .string()
              .optional()
              .describe('AAAA-MM do início, se faz menos de 1 ano'),
          })
          .optional()
          .describe('Perfil do Simples: dá a alíquota efetiva da nota e o DAS'),
        percentualTributosSN: z
          .number()
          .optional()
          .describe('Percentual fixo na nota, só sem perfil do Simples'),
        nomePdf: z.string().optional(),
        integraContador: z
          .object({ ambiente: z.literal('demonstracao') })
          .optional()
          .describe('Liga declarar_simples e gerar_das; hoje só no ambiente de demonstração'),
      },
    },
    (campos) =>
      responder(async () => {
        const c = await configurarComSimples(campos);
        const linhas = [
          'Configuração gravada.',
          `Emitente: ${c.emitente.cnpj}, município ${c.emitente.codMunicipio}`,
          `Ambiente: ${NOMES_AMBIENTE[c.ambiente]}`,
          `Certificado: ${c.certificado}`,
          `PDFs em: ${c.pastaSaida}`,
          c.simples
            ? `Simples: Anexo ${c.simples.anexo}, folha mensal ${reais(c.simples.folhaMensal)}`
            : `Tributos do Simples na nota: ${percentual(c.percentualTributosSN ?? 0)} fixo`,
          `Clientes: ${Object.keys(c.clientes).join(', ') || 'nenhum; cadastre com cadastrar_cliente'}`,
          c.integraContador ? 'Integra Contador: ambiente de demonstração' : '',
          `A senha do certificado não vai no config: ${ONDE_GUARDAR_SENHA}`,
        ];
        return linhas.filter(Boolean).join('\n');
      }),
  );

  servidor.registerTool(
    'calcular_das',
    {
      description:
        'Estima o DAS do Simples de uma competência pelo perfil do config: RBT12, fator R, anexo, ' +
        'alíquota efetiva, valor e vencimento. Não transmite nada.',
      inputSchema: {
        competencia: z.string().optional().describe('MM/AAAA; padrão: o mês anterior'),
      },
    },
    ({ competencia: texto }) =>
      responder(async () => {
        const c = competenciaDoDas(texto);
        const d = await servico().calcularDas(c);
        return comAviso([
          `DAS estimado de ${formatarCompetencia(c)}: ${reais(d.valor)}, vence em ${d.vencimento.toLocaleDateString('pt-BR')}.`,
          `Receita do mês: ${reais(d.receitaMes)}`,
          `RBT12: ${reais(d.rbt12)}`,
          `Fator R: ${percentual(d.fatorR * 100)}, Anexo ${d.anexo}`,
          `Alíquota efetiva: ${percentual(d.aliquotaEfetiva * 100)}`,
          'O PGDAS-D arredonda tributo por tributo; centavos de diferença são esperados.',
          ...(d.aviso ? [`Atenção: ${d.aviso}`] : []),
        ]);
      }),
  );

  servidor.registerTool(
    'declarar_simples',
    {
      description:
        'Declara o PGDAS-D de uma competência pela Integra Contador do SERPRO. Sem confirmar, ' +
        'simula (nada é transmitido) e mostra o valor calculado pelo SERPRO ao lado da estimativa ' +
        'local; com confirmar: true, o usuário confirma na tela e a declaração é transmitida. No ' +
        'ambiente de demonstração, receita e folha reais vão ao gateway de teste do SERPRO com o ' +
        'CNPJ fictício dele, e a resposta é sempre a mesma.',
      inputSchema: {
        competencia: z.string().optional().describe('MM/AAAA; padrão: o mês anterior'),
        confirmar: z.boolean().optional().describe('true para transmitir de verdade'),
      },
    },
    ({ competencia: texto, confirmar }) =>
      responder(async () => {
        const c = competenciaDoDas(texto);
        if (confirmar) exigirConfirmacaoNaTela();
        const d = das();
        const p = await d.previa(c);
        const demo = p.ambiente === 'demonstracao';
        const linhas = [
          `Transmitir a declaração do PGDAS-D de ${formatarCompetencia(c)}: receita ${reais(p.calculo.receitaMes)}, DAS ${reais(p.totalSerpro)}?`,
          `Ambiente: ${demo ? 'demonstração do SERPRO (dados fictícios, sem validade)' : 'produção'}`,
          `Estimativa local: ${reais(p.calculo.valor)} (Anexo ${p.calculo.anexo}, alíquota ${percentual(p.calculo.aliquotaEfetiva * 100)})`,
          'Declaração transmitida só se corrige por retificação.',
          ...(p.calculo.aviso ? [`Atenção: ${p.calculo.aviso}`] : []),
        ];
        const diferenca = Math.abs(p.totalSerpro - p.calculo.valor);
        if (diferenca > 1 && !demo) {
          linhas.push(
            `Atenção: o SERPRO calculou ${reais(diferenca)} a mais ou a menos que a estimativa.`,
          );
        }
        if (!confirmar) {
          return `Prévia (simulada, nada transmitido):\n${linhas.join('\n')}\nPara transmitir, chame de novo com confirmar: true; o usuário confirma na tela.`;
        }
        if (!(await confirmarNaTela(linhas))) {
          return 'Declaração desistida pelo usuário. Nada foi transmitido.';
        }
        const r = await d.declarar(p);
        return [
          `Declaração transmitida: ${r.idDeclaracao}`,
          r.recibo ? `Recibo: ${r.recibo}` : '',
          r.declaracao ? `Declaração: ${r.declaracao}` : '',
          ...r.mensagens,
          'Gere a guia com gerar_das.',
        ]
          .filter(Boolean)
          .join('\n');
      }),
  );

  servidor.registerTool(
    'gerar_das',
    {
      description:
        'Gera o DAS (guia de pagamento) de uma competência já declarada, pela Integra Contador, e ' +
        'grava o PDF.',
      inputSchema: {
        competencia: z.string().optional().describe('MM/AAAA; padrão: o mês anterior'),
      },
    },
    ({ competencia: texto }) =>
      responder(async () => {
        const c = competenciaDoDas(texto);
        const r = await das().gerarDas(c);
        return [
          `DAS de ${formatarCompetencia(c)}: ${reais(r.valores.total)}, vence em ${r.vencimento}.`,
          `Número: ${r.numeroDocumento}`,
          r.pdfPath ? `PDF: ${r.pdfPath}` : 'O SERPRO não devolveu o PDF.',
          das().ambiente === 'demonstracao'
            ? 'Ambiente de demonstração: a guia é fictícia e não serve para pagar.'
            : '',
        ]
          .filter(Boolean)
          .join('\n');
      }),
  );

  return servidor;
}
