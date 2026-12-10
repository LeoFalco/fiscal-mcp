#!/usr/bin/env node
// Teste real antes do PR: emite, lista, baixa e cancela uma nota na produção restrita (sem validade
// fiscal), com o dist/ desta pasta. Parte do config do usuário, mas grava uma cópia forçada para
// producao-restrita: não há como este script emitir nota real. Aceita sozinho as perguntas na tela
// e imprime cada uma. Uso: npm run build && node scripts/teste-producao-restrita.mjs [cliente]
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const origem =
  process.env.FISCAL_MCP_CONFIG ?? join(homedir(), '.config', 'fiscal-mcp', 'config.json');
const config = { ...JSON.parse(readFileSync(origem, 'utf8')), ambiente: 'producao-restrita' };
const cliente = process.argv[2] ?? Object.keys(config.clientes ?? {})[0];
if (!cliente) throw new Error('O config não tem cliente: cadastre um antes.');
const copia = join(mkdtempSync(join(tmpdir(), 'fiscal-mcp-restrita-')), 'config.json');
writeFileSync(copia, JSON.stringify(config), { mode: 0o600 });

const raiz = fileURLToPath(new URL('..', import.meta.url));
const c = new Client(
  { name: 'teste-restrita', version: '1' },
  { capabilities: { elicitation: {} } },
);
c.setRequestHandler(ElicitRequestSchema, async (req) => {
  if (!req.params.message.includes('Produção restrita')) {
    console.log(`>>> RECUSADA (não é produção restrita):\n${req.params.message}`);
    return { action: 'decline' };
  }
  console.log(`>>> pergunta na tela, aceita:\n${req.params.message}`);
  return { action: 'accept' };
});
await c.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(raiz, 'dist', 'index.js')],
    env: { ...process.env, FISCAL_MCP_CONFIG: copia },
  }),
);

let falhou = false;
async function chamar(name, args) {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  const texto = r.content.map((x) => x.text).join('\n');
  console.log(`--- ${name}${r.isError ? ' (ERRO)' : ''}\n${texto}`);
  if (r.isError) falhou = true;
  return texto;
}

const hoje = new Date();
const competencia = `${String(hoje.getMonth() + 1).padStart(2, '0')}/${hoje.getFullYear()}`;
const emitida = await chamar('emitir_nfse', {
  cliente,
  competencia,
  confirmar: true,
  mesmoAssim: true,
});
const chave = /Chave: (\S+)/.exec(emitida)?.[1];
if (chave) {
  await chamar('listar_nfse_do_mes', { competencia });
  await chamar('baixar_nfse', { chave });
  await chamar('cancelar_nfse', {
    chave,
    motivo: 'erro-emissao',
    justificativa: 'Teste do fiscal-mcp em producao restrita',
    confirmar: true,
  });
  const lista = await chamar('listar_nfse_do_mes', { competencia });
  if (!lista.includes(`${chave} (mcp, cancelada`)) falhou = true;
} else {
  falhou = true;
}
await c.close();
console.log(
  falhou ? '\nFALHOU' : '\nOK: emitida, listada, baixada e cancelada na produção restrita.',
);
process.exit(falhou ? 1 : 0);
