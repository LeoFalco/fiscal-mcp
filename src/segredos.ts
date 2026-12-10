import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Config } from './config.js';

export type LeitorDeSegredo = (servico: string, conta: string) => Promise<string>;

export const SERVICO_KEYCHAIN = 'fiscal-mcp';
export const CONTA_SENHA_CERT = 'cert-password';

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

export async function carregarCertificado(
  cfg: Pick<Config, 'certificadoPfx'>,
  ler: LeitorDeSegredo,
): Promise<{ pfx: Buffer; password: string }> {
  let pfx: Buffer;
  try {
    pfx = await readFile(cfg.certificadoPfx);
  } catch {
    throw new Error(`Certificado não encontrado em ${cfg.certificadoPfx}.`);
  }
  let password: string;
  try {
    password = await ler(SERVICO_KEYCHAIN, CONTA_SENHA_CERT);
  } catch {
    // A mensagem original do security não é repassada: pode ecoar o que foi pedido.
    throw new Error(
      `Senha do certificado não encontrada no Keychain (serviço ${SERVICO_KEYCHAIN}, conta ${CONTA_SENHA_CERT}). ` +
        `Guarde com: security add-generic-password -s ${SERVICO_KEYCHAIN} -a ${CONTA_SENHA_CERT} -w`,
    );
  }
  return { pfx, password };
}
