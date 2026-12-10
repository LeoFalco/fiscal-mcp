#!/usr/bin/env node
import './fuso.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type A1Certificate, Ambiente, NfseClient, parsePfx } from 'open-nfse';
import { CAMINHO_PADRAO, carregarConfig } from './config.js';
import { criarContadorEmArquivo, criarRegistro, criarRetryStoreEmArquivo } from './estado.js';
import { clientePreguicoso } from './nfse/preguicoso.js';
import { criarServicoNfse } from './nfse/servico.js';
import { carregarCertificado, lerSegredoDoKeychain } from './segredos.js';
import { criarServidor } from './server.js';

async function principal(): Promise<void> {
  const caminhoConfig = process.env.FISCAL_MCP_CONFIG ?? CAMINHO_PADRAO;
  const config = carregarConfig(caminhoConfig);
  const retryStore = criarRetryStoreEmArquivo(config.pastaEstado);
  // Lido uma vez para o cliente e para o aviso de vencimento; erro tenta de novo na próxima chamada.
  let cert: Promise<A1Certificate> | undefined;
  const certificado = () => {
    cert ??= carregarCertificado(config, lerSegredoDoKeychain)
      .then(({ pfx, password }) => parsePfx(pfx, password))
      .catch((e) => {
        cert = undefined;
        throw e;
      });
    return cert;
  };
  const cliente = clientePreguicoso(
    async () =>
      new NfseClient({
        layout: 'nt009',
        ambiente: config.ambiente === 'producao' ? Ambiente.Producao : Ambiente.ProducaoRestrita,
        certificado: { load: certificado },
        dpsCounter: criarContadorEmArquivo(config.pastaEstado),
        retryStore,
      }),
  );
  const servico = criarServicoNfse({
    cliente,
    config,
    registro: criarRegistro(config.pastaEstado),
    retryStore,
    agora: () => new Date(),
    validadeCertificado: async () => (await certificado()).expiresOn,
    caminhoConfig,
  });
  await criarServidor(servico).connect(new StdioServerTransport());
}

principal().catch((e: Error) => {
  process.stderr.write(`fiscal-mcp: ${e.message}\n`);
  process.exit(1);
});
