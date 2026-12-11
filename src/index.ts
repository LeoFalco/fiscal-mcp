#!/usr/bin/env node
import './fuso.js';
import { statSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type A1Certificate, Ambiente, NfseClient, parsePfx } from 'open-nfse';
import { CAMINHO_PADRAO, type Config, carregarConfig, configurarEmpresa } from './config.js';
import { criarServicoDas } from './das.js';
import { criarContadorEmArquivo, criarRegistro, criarRetryStoreEmArquivo } from './estado.js';
import { criarIntegraContador } from './integra.js';
import { clientePreguicoso } from './nfse/preguicoso.js';
import { criarServicoNfse } from './nfse/servico.js';
import { carregarCertificado, lerSegredoDoKeychain } from './segredos.js';
import { criarServidor, type Servicos } from './server.js';

function montar(config: Config, caminhoConfig: string): Servicos {
  const retryStore = criarRetryStoreEmArquivo(config.pastaEstado);
  const dpsCounter = criarContadorEmArquivo(config.pastaEstado);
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
        dpsCounter,
        retryStore,
      }),
  );
  const nfse = criarServicoNfse({
    cliente,
    config,
    registro: criarRegistro(config.pastaEstado),
    retryStore,
    dpsCounter,
    agora: () => new Date(),
    validadeCertificado: async () => (await certificado()).expiresOn,
    caminhoConfig,
  });
  const das =
    config.integraContador && config.simples
      ? criarServicoDas({ nfse, config, integra: criarIntegraContador() })
      : undefined;
  return { ...nfse, das };
}

async function principal(): Promise<void> {
  const caminhoConfig = process.env.FISCAL_MCP_CONFIG ?? CAMINHO_PADRAO;
  // Montado na primeira ferramenta: sem config, o MCP sobe e o erro pede o configurar_empresa.
  let montado: { servicos: Servicos; certificado: string; versao: number } | undefined;
  const versao = (arquivo: string) => statSync(arquivo, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const obter = () => {
    // A open-nfse guarda o certificado no cliente: arquivo trocado (renovação) remonta tudo.
    if (montado && versao(montado.certificado) !== montado.versao) montado = undefined;
    if (!montado) {
      const config = carregarConfig(caminhoConfig);
      const servicos = montar(config, caminhoConfig);
      montado = { servicos, certificado: config.certificado, versao: versao(config.certificado) };
    }
    return montado.servicos;
  };
  const configurar = async (campos: Parameters<typeof configurarEmpresa>[1]) => {
    const config = await configurarEmpresa(caminhoConfig, campos);
    montado = undefined; // a próxima chamada remonta com o config novo
    return config;
  };
  await criarServidor(obter, () => new Date(), configurar).connect(new StdioServerTransport());
}

principal().catch((e: Error) => {
  process.stderr.write(`fiscal-mcp: ${e.message}\n`);
  process.exit(1);
});
