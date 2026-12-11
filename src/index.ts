#!/usr/bin/env node
import './fuso.js';
import { statSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type A1Certificate, Ambiente, NfseClient, parsePfx } from 'open-nfse';
import {
  adicionarCliente,
  CAMINHO_PADRAO,
  type Config,
  carregarConfig,
  configurarEmpresa,
} from './config.js';
import { criarServicoDas } from './das.js';
import { criarContadorEmArquivo, criarRegistro, criarRetryStoreEmArquivo } from './estado.js';
import { criarIntegraContador } from './integra.js';
import { criarServicoNfse } from './nfse/servico.js';
import { avisoDeValidade, carregarCertificado, lerSegredoDoKeychain } from './segredos.js';
import { criarServidor, type Servicos } from './server.js';

/** Promessa criada na primeira chamada e reaproveitada; se falhar, a próxima chamada tenta de novo. */
function memoizar<T>(criar: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    p ??= criar().catch((e) => {
      p = undefined;
      throw e;
    });
    return p;
  };
}

function montar(config: Config): Servicos {
  const retryStore = criarRetryStoreEmArquivo(config.pastaEstado);
  const dpsCounter = criarContadorEmArquivo(config.pastaEstado);
  // A open-nfse só chama o load na primeira operação: certificado ou senha faltando vira erro da
  // ferramenta, visível na conversa, em vez de derrubar o MCP na subida.
  const certificado = memoizar(async (): Promise<A1Certificate> => {
    const { pfx, password } = await carregarCertificado(config, lerSegredoDoKeychain);
    return parsePfx(pfx, password);
  });
  const nfse = criarServicoNfse({
    cliente: new NfseClient({
      layout: 'nt009',
      ambiente: config.ambiente === 'producao' ? Ambiente.Producao : Ambiente.ProducaoRestrita,
      certificado: { load: certificado },
      dpsCounter,
      retryStore,
    }),
    config,
    registro: criarRegistro(config.pastaEstado),
    retryStore,
    dpsCounter,
    agora: () => new Date(),
  });
  return {
    ...nfse,
    das:
      config.integraContador && config.simples
        ? criarServicoDas({
            nfse,
            perfil: config.simples,
            pastaSaida: config.pastaSaida,
            integra: criarIntegraContador(),
          })
        : undefined,
    avisoCertificado: async () => avisoDeValidade((await certificado()).expiresOn, new Date()),
  };
}

async function principal(): Promise<void> {
  const caminhoConfig = process.env.FISCAL_MCP_CONFIG ?? CAMINHO_PADRAO;
  // Montado na primeira ferramenta: sem config, o MCP sobe e o erro pede o configurar_empresa.
  let montado: { servicos: Servicos; certificado: string; versao: number } | undefined;
  const versao = (arquivo: string) => statSync(arquivo, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const servicos = () => {
    // A open-nfse guarda o certificado no cliente: arquivo trocado (renovação) remonta tudo.
    if (montado && versao(montado.certificado) !== montado.versao) montado = undefined;
    if (!montado) {
      const config = carregarConfig(caminhoConfig);
      montado = {
        servicos: montar(config),
        certificado: config.certificado,
        versao: versao(config.certificado),
      };
    }
    return montado.servicos;
  };
  /** Mudou o config: a próxima chamada remonta com ele. */
  const remontando =
    <A extends unknown[], R>(f: (caminho: string, ...a: A) => Promise<R>) =>
    async (...a: A) => {
      const r = await f(caminhoConfig, ...a);
      montado = undefined;
      return r;
    };
  await criarServidor({
    servicos,
    configuracao: {
      configurarEmpresa: remontando(configurarEmpresa),
      cadastrarCliente: remontando(adicionarCliente),
    },
  }).connect(new StdioServerTransport());
}

principal().catch((e: Error) => {
  process.stderr.write(`fiscal-mcp: ${e.message}\n`);
  process.exit(1);
});
