import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Config } from './config.js';

export type LeitorDeSegredo = (servico: string, conta: string) => Promise<string>;

const SERVICO_KEYCHAIN = 'fiscal-mcp';
const CONTA_SENHA_CERT = 'cert-password';

export const lerSegredoDoKeychain: LeitorDeSegredo = async (servico, conta) => {
  const { stdout } = await promisify(execFile)('security', [
    'find-generic-password',
    '-s',
    servico,
    '-a',
    conta,
    '-w',
  ]);
  return stdout.replace(/\n$/, '');
};

const VARIAVEL_SENHA = 'FISCAL_MCP_CERT_PASSWORD';
const COMANDO_KEYCHAIN = `security add-generic-password -s ${SERVICO_KEYCHAIN} -a ${CONTA_SENHA_CERT} -w`;

export const ONDE_GUARDAR_SENHA =
  `no macOS, guarde no Keychain com \`${COMANDO_KEYCHAIN}\`; em outro sistema, ` +
  `na variável ${VARIAVEL_SENHA} do MCP.`;

const DIA_MS = 86_400_000;

/** Aviso de certificado vencido ou a 30 dias de vencer; undefined quando falta mais. */
export function avisoDeValidade(validade: Date, agora: Date): string | undefined {
  const dias = Math.ceil((validade.getTime() - agora.getTime()) / DIA_MS);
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

export async function carregarCertificado(
  cfg: Pick<Config, 'certificado'>,
  ler: LeitorDeSegredo,
  ambiente: NodeJS.ProcessEnv = process.env,
  plataforma: NodeJS.Platform = process.platform,
): Promise<{ pfx: Buffer; password: string }> {
  let pfx: Buffer;
  try {
    pfx = await readFile(cfg.certificado);
  } catch {
    throw new Error(`Certificado não encontrado em ${cfg.certificado}.`);
  }
  const daVariavel = ambiente[VARIAVEL_SENHA];
  if (daVariavel) return { pfx, password: daVariavel };
  if (plataforma !== 'darwin') {
    throw new Error(
      `Senha do certificado não encontrada. Defina a variável ${VARIAVEL_SENHA} no ambiente do MCP.`,
    );
  }
  try {
    return { pfx, password: await ler(SERVICO_KEYCHAIN, CONTA_SENHA_CERT) };
  } catch {
    // A mensagem original do security não é repassada: pode ecoar o que foi pedido.
    throw new Error(
      `Senha do certificado não encontrada no Keychain (serviço ${SERVICO_KEYCHAIN}, conta ${CONTA_SENHA_CERT}) ` +
        `nem na variável ${VARIAVEL_SENHA}. Guarde no Keychain com: ${COMANDO_KEYCHAIN}`,
    );
  }
}
