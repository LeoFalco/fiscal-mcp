import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { Config } from '../src/config.js';
import { carregarCertificado } from '../src/segredos.js';

function config(certificado: string): Pick<Config, 'certificado'> {
  return { certificado };
}

const semEnv = {};

test('senha ausente no Keychain dá erro claro sem segredo', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'pfx-'));
  const pfx = join(pasta, 'cert.pfx');
  writeFileSync(pfx, 'binario');
  const falha = carregarCertificado(
    config(pfx),
    async () => {
      throw new Error('security: SecKeychainSearchCopyNext: item não encontrado segredo123');
    },
    semEnv,
    'darwin',
  );
  await expect(falha).rejects.toThrow(
    'Senha do certificado não encontrada no Keychain (serviço fiscal-mcp, conta cert-password)',
  );
  await expect(falha).rejects.toThrow('FISCAL_MCP_CERT_PASSWORD');
  await expect(falha).rejects.not.toThrow('segredo123');
});

test('pfx inexistente cita o caminho', async () => {
  await expect(carregarCertificado(config('/nao/existe.pfx'), async () => 'x')).rejects.toThrow(
    '/nao/existe.pfx',
  );
});

test('lê pfx e senha', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'pfx-'));
  const pfx = join(pasta, 'cert.pfx');
  writeFileSync(pfx, 'binario');
  const lidos: string[] = [];
  const cert = await carregarCertificado(
    config(pfx),
    async (s, c) => {
      lidos.push(`${s}/${c}`);
      return 'senha';
    },
    semEnv,
    'darwin',
  );
  expect(cert.password).toBe('senha');
  expect(cert.pfx.toString()).toBe('binario');
  expect(lidos).toEqual(['fiscal-mcp/cert-password']);
});

test('a variável de ambiente vence e o Keychain não é chamado', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'pfx-'));
  const pfx = join(pasta, 'cert.pfx');
  writeFileSync(pfx, 'binario');
  let chamou = false;
  const cert = await carregarCertificado(
    config(pfx),
    async () => {
      chamou = true;
      return 'do-keychain';
    },
    { FISCAL_MCP_CERT_PASSWORD: 'da-env' },
    'darwin',
  );
  expect(cert.password).toBe('da-env');
  expect(chamou).toBe(false);
});

test('fora do macOS sem a variável, o erro só cita a variável', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'pfx-'));
  const pfx = join(pasta, 'cert.pfx');
  writeFileSync(pfx, 'binario');
  let chamou = false;
  const falha = carregarCertificado(
    config(pfx),
    async () => {
      chamou = true;
      return 'x';
    },
    semEnv,
    'linux',
  );
  await expect(falha).rejects.toThrow('FISCAL_MCP_CERT_PASSWORD');
  await expect(falha).rejects.not.toThrow('security');
  expect(chamou).toBe(false);
});
