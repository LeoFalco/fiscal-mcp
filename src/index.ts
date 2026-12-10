#!/usr/bin/env node
import './fuso.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Ambiente, NfseClient } from 'open-nfse';
import { carregarConfig } from './config.js';
import { criarContadorEmArquivo, criarRegistro, criarRetryStoreEmArquivo } from './estado.js';
import { clientePreguicoso } from './nfse/preguicoso.js';
import { criarServicoNfse } from './nfse/servico.js';
import { carregarCertificado, lerSegredoDoKeychain } from './segredos.js';
import { criarServidor } from './server.js';

async function principal(): Promise<void> {
  const config = carregarConfig();
  const retryStore = criarRetryStoreEmArquivo(config.pastaEstado);
  const cliente = clientePreguicoso(
    async () =>
      new NfseClient({
        layout: 'nt009',
        ambiente: config.ambiente === 'producao' ? Ambiente.Producao : Ambiente.ProducaoRestrita,
        certificado: await carregarCertificado(config, lerSegredoDoKeychain),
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
  });
  await criarServidor(servico).connect(new StdioServerTransport());
}

principal().catch((e: Error) => {
  process.stderr.write(`fiscal-mcp: ${e.message}\n`);
  process.exit(1);
});
