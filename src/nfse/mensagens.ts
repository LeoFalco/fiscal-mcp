import type { ReceitaRejectionError } from 'open-nfse';

export function explicarRejeicao(e: ReceitaRejectionError): string {
  const complemento = e.complemento ? ` (${e.complemento})` : '';
  return `Rejeitada pela SEFIN [${e.codigo}]: ${e.descricao}${complemento}`;
}
