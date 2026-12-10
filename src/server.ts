import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { JustificativaCancelamento } from 'open-nfse';
import { z } from 'zod';
import { competenciaDeData, formatarCompetencia, parseCompetencia } from './competencia.js';
import { numeroDaChave } from './nfse/chave.js';
import type { Previa, ServicoNfse } from './nfse/servico.js';

const { version: versao } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

const reais = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');

const AMBIENTES = {
  producao: 'Produção (nota com validade fiscal)',
  'producao-restrita': 'Produção restrita (teste, sem validade)',
};

function resumo(p: Previa): string[] {
  const linhas = [
    `NFS-e de ${formatarCompetencia(p.competencia)} para ${p.cliente}`,
    `Ambiente: ${AMBIENTES[p.ambiente]}`,
    `Tomador: ${p.tomador.nome} (${p.tomador.cnpj})`,
    `Serviço: ${p.servico}`,
    `Valor: ${reais(p.valor)}`,
  ];
  for (const n of p.existentes) {
    const quem = n.tomadorCnpj ? '' : ' (ilegível, tomador desconhecido)';
    linhas.push(`Atenção: já existe nota nesta competência${quem}, chave ${n.chaveAcesso}.`);
  }
  return linhas;
}

/** Teto da receita bruta anual do Simples Nacional (EPP). */
const TETO_SIMPLES = 4_800_000;

const MOTIVOS = {
  'erro-emissao': JustificativaCancelamento.ErroEmissao,
  'servico-nao-prestado': JustificativaCancelamento.ServicoNaoPrestado,
  outros: JustificativaCancelamento.Outros,
} as const;

const chave = z.string().describe('Chave de acesso da NFS-e (50 dígitos)');

type Resposta = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function responder(fazer: () => Promise<string>): Promise<Resposta> {
  try {
    return { content: [{ type: 'text', text: await fazer() }] };
  } catch (e) {
    return { content: [{ type: 'text', text: (e as Error).message }], isError: true };
  }
}

export function criarServidor(
  servico: ServicoNfse,
  agora: () => Date = () => new Date(),
): McpServer {
  const servidor = new McpServer({ name: 'fiscal-mcp', version: versao });
  const competencia = (texto?: string) =>
    texto ? parseCompetencia(texto, agora()) : competenciaDeData(agora());
  const comAviso = async (linhas: string[]) => {
    const aviso = await servico.avisoCertificado();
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
          const p = await servico.previa(c, cliente, valor);
          return comAviso([
            `Prévia da ${resumo(p).join('\n')}`,
            p.existentes.length > 0 && !mesmoAssim
              ? 'Para emitir outra mesmo assim, chame com confirmar: true e mesmoAssim: true.'
              : 'Para emitir, chame de novo com confirmar: true; o usuário confirma na tela.',
          ]);
        }
        exigirConfirmacaoNaTela();
        const p = await servico.previa(c, cliente, valor);
        if (p.existentes.length > 0 && !mesmoAssim) {
          throw new Error(
            `${resumo(p).join('\n')}\nSe a segunda nota é intencional, chame de novo com mesmoAssim: true.`,
          );
        }
        const aceitou = await confirmarNaTela([
          `Emitir NFS-e de ${reais(p.valor)} para ${p.cliente} em ${formatarCompetencia(p.competencia)}?`,
          ...resumo(p).slice(1),
        ]);
        if (!aceitou) return 'Emissão cancelada pelo usuário. Nada foi transmitido.';
        const r = await servico.emitir(c, { cliente, valor, mesmoAssim });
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
        const { notas, total } = await servico.listar(c, cliente);
        const cabecalho = `${notas.length} ${notas.length === 1 ? 'nota' : 'notas'} em ${formatarCompetencia(c)}, total ${reais(total)} (sem as canceladas).`;
        return comAviso([
          cabecalho,
          ...notas.map(
            (n) =>
              `- ${reais(n.valor)} para ${servico.nomeDoTomador(n.tomadorCnpj)}, chave ${n.chaveAcesso} (${n.origem}${n.situacao === 'cancelada' ? ', cancelada' : ''}${n.pdfPath ? `, PDF ${n.pdfPath}` : ''})`,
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
        const n = await servico.nota(ch);
        const linhas = [
          `Cancelar a NFS-e ${numeroDaChave(ch)} de ${reais(n.valor)} para ${servico.nomeDoTomador(n.tomadorCnpj)} em ${formatarCompetencia(n.competencia)}?`,
          `Ambiente: ${AMBIENTES[servico.ambiente]}`,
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
        const r = await servico.cancelar(ch, MOTIVOS[motivo], justificativa);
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
        const { pdfPath, nota } = await servico.baixar(ch);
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
        const f = await servico.faturamento(c);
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
        await servico.cadastrarCliente(apelido, { cnpj, nome, valorPadrao });
        return `Cliente ${apelido} cadastrado: ${nome} (${cnpj}), ${reais(valorPadrao)} por mês, serviço padrão do config.`;
      }),
  );

  return servidor;
}
