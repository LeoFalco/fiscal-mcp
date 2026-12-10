import type { ClienteNfse } from './servico.js';

/**
 * Cria o cliente real só na primeira chamada. Assim, falta de certificado ou de senha vira erro
 * da ferramenta, visível na conversa, em vez de derrubar o MCP na subida.
 */
export function clientePreguicoso(criar: () => Promise<ClienteNfse>): ClienteNfse {
  let pronto: Promise<ClienteNfse> | undefined;
  const obter = () => {
    pronto ??= criar().catch((e) => {
      pronto = undefined;
      throw e;
    });
    return pronto;
  };
  return {
    emitir: (async (p: Parameters<ClienteNfse['emitir']>[0]) =>
      (await obter()).emitir(p)) as ClienteNfse['emitir'],
    fetchByNsu: async (p) => (await obter()).fetchByNsu(p),
    replayPendingEvents: async (s) => (await obter()).replayPendingEvents(s),
    gerarDanfse: async (n, o) => (await obter()).gerarDanfse(n, o),
    cancelar: async (p) => (await obter()).cancelar(p),
    fetchByChave: async (c) => (await obter()).fetchByChave(c),
  };
}
