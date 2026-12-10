import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { competenciaDeData, formatarCompetencia, parseCompetencia } from './competencia.js';
import type { ServicoNfse } from './nfse/servico.js';
import { versao } from './versao.js';

const reais = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');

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
        'Emite a NFS-e mensal para a ACME no Sistema Nacional NFS-e. Sem confirmar, só mostra a prévia; ' +
        'com confirmar: true, transmite. Recusa se a competência já tiver nota.',
      inputSchema: {
        competencia: z.string().optional().describe('MM/AAAA; padrão: mês atual'),
        valor: z
          .number()
          .positive()
          .optional()
          .describe('Valor do serviço em reais; padrão: o do config'),
        confirmar: z.boolean().optional().describe('true para emitir de verdade'),
      },
    },
    ({ competencia: texto, valor, confirmar }) =>
      responder(async () => {
        const c = competencia(texto);
        if (!confirmar) {
          const p = await servico.previa(c, valor);
          const linhas = [
            `Prévia da NFS-e de ${formatarCompetencia(c)}:`,
            `Tomador: ${p.tomador.nome} (${p.tomador.cnpj})`,
            `Serviço: ${p.servico}`,
            `Valor: ${reais(p.valor)}`,
          ];
          if (p.jaEmitida) {
            linhas.push(
              `Atenção: já existe nota desta competência (chave ${p.jaEmitida.chaveAcesso}).`,
            );
          } else {
            linhas.push('Para emitir, chame de novo com confirmar: true.');
          }
          return linhas.join('\n');
        }
        const r = await servico.emitir(c, valor);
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
      inputSchema: { competencia: z.string().describe('MM/AAAA') },
    },
    ({ competencia: texto }) =>
      responder(async () => {
        const c = competencia(texto);
        const { notas, total } = await servico.listar(c);
        const cabecalho = `${notas.length} ${notas.length === 1 ? 'nota' : 'notas'} em ${formatarCompetencia(c)}, total ${reais(total)}.`;
        return [
          cabecalho,
          ...notas.map(
            (n) =>
              `- ${reais(n.valor)} para ${n.tomadorCnpj}, chave ${n.chaveAcesso} (${n.origem}${n.pdfPath ? `, PDF ${n.pdfPath}` : ''})`,
          ),
        ].join('\n');
      }),
  );

  return servidor;
}
