import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { competenciaDeData, formatarCompetencia, parseCompetencia } from './competencia.js';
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
          return [
            `Prévia da ${resumo(p).join('\n')}`,
            p.existentes.length > 0 && !mesmoAssim
              ? 'Para emitir outra mesmo assim, chame com confirmar: true e mesmoAssim: true.'
              : 'Para emitir, chame de novo com confirmar: true; o usuário confirma na tela.',
          ].join('\n');
        }
        // A confirmação vem do usuário, não do parâmetro: quem passa confirmar é o modelo.
        if (!servidor.server.getClientCapabilities()?.elicitation) {
          throw new Error(
            'Este cliente MCP não pergunta ao usuário (falta suporte a elicitation), e o fiscal-mcp ' +
              'só emite com a confirmação dele na tela. Nada foi transmitido.',
          );
        }
        const p = await servico.previa(c, cliente, valor);
        if (p.existentes.length > 0 && !mesmoAssim) {
          throw new Error(
            `${resumo(p).join('\n')}\nSe a segunda nota é intencional, chame de novo com mesmoAssim: true.`,
          );
        }
        const decisao = await servidor.server.elicitInput({
          // O Claude Code mostra só as 3 primeiras linhas: o que importa vai nelas.
          message: [
            `Emitir NFS-e de ${reais(p.valor)} para ${p.cliente} em ${formatarCompetencia(p.competencia)}?`,
            ...resumo(p).slice(1),
          ].join('\n'),
          requestedSchema: { type: 'object', properties: {} },
        });
        if (decisao.action !== 'accept')
          return 'Emissão cancelada pelo usuário. Nada foi transmitido.';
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
        const cabecalho = `${notas.length} ${notas.length === 1 ? 'nota' : 'notas'} em ${formatarCompetencia(c)}, total ${reais(total)}.`;
        return [
          cabecalho,
          ...notas.map(
            (n) =>
              `- ${reais(n.valor)} para ${servico.nomeDoTomador(n.tomadorCnpj)}, chave ${n.chaveAcesso} (${n.origem}${n.pdfPath ? `, PDF ${n.pdfPath}` : ''})`,
          ),
        ].join('\n');
      }),
  );

  return servidor;
}
