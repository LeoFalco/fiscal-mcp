import type { ReceitaRejectionError } from 'open-nfse';

export function explicarRejeicao(e: ReceitaRejectionError): string {
  return `Rejeitada pela SEFIN [${e.codigo}]: ${e.descricao}`;
}
