import type { Competencia } from '../competencia.js';

// Chave de acesso da NFS-e (50 dígitos): município (7), ambiente (1), tipo de inscrição (1),
// inscrição (14), número da NFS-e (13), ano e mês da emissão AAMM (4), código (9), DV (1).

export function cnpjDaChave(chave: string): string {
  return chave.slice(9, 23);
}

/** Número da NFS-e (nNFSe) sem zeros à esquerda. */
export function numeroDaChave(chave: string): string {
  return chave.slice(23, 36).replace(/^0+(?=.)/, '');
}

export function competenciaDaChave(chave: string): Competencia {
  const aamm = chave.slice(36, 40);
  return { ano: 2000 + Number(aamm.slice(0, 2)), mes: Number(aamm.slice(2, 4)) };
}

/** Competência, valor e tomador de uma DPS assinada, para reenvios cuja resposta veio ilegível. */
export function dadosDaDps(
  xml: string,
): { competencia: Competencia; valor: number; tomadorCnpj: string | null } | undefined {
  const d = /<dCompet>(\d{4})-(\d{2})-\d{2}<\/dCompet>/.exec(xml);
  const v = /<vServ>([\d.]+)<\/vServ>/.exec(xml);
  if (!d || !v) return undefined;
  const t = /<toma>\s*<CNPJ>(\d{14})<\/CNPJ>/.exec(xml);
  return {
    competencia: { ano: Number(d[1]), mes: Number(d[2]) },
    valor: Number(v[1]),
    tomadorCnpj: t?.[1] ?? null,
  };
}

/** Chave da nota a que um documento de evento se refere. */
export function chaveDoEvento(xml: string): string | undefined {
  return /<chNFSe>([^<]{50})<\/chNFSe>/.exec(xml)?.[1];
}

/** Série e nDPS da DPS embutida na nota, legível mesmo quando o resto do XML não é. */
export function numeroDaDps(xml: string): { serie: string; nDPS: number } | undefined {
  const m = /<serie>(\d+)<\/serie>\s*<nDPS>(\d+)<\/nDPS>/.exec(xml);
  return m?.[1] && m[2] ? { serie: m[1], nDPS: Number(m[2]) } : undefined;
}
