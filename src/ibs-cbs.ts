import { type Competencia, indiceMes } from './competencia.js';

/**
 * Prazos de obrigatoriedade das informações de IBS/CBS na NFS-e para optante
 * do Simples Nacional (Ato Conjunto RFB/CGIBS nº 4/2026, art. 1º, III e § 1º,
 * com a redação do Ato Conjunto nº 7, de 11/11/2026).
 *
 * O que decide é a competência (dCompet), não a data de emissão. As datas
 * ficam parametrizadas: a cobrança já mudou uma vez (acordo homologado no STF
 * em 21/12/2026) e a obrigatoriedade das informações pode ser revista.
 */
export type PrazosIbsCbs = {
  /** Serviços em geral da lista da LC 116, locações, condomínio, bens imateriais etc. */
  geral: Competencia;
  /** Plataformas digitais e subitens 1.03, 1.05, 1.09 e 16.01 da LC 116. */
  marco: Competencia;
};

export const PRAZOS_IBS_CBS: PrazosIbsCbs = {
  geral: { mes: 1, ano: 2027 },
  marco: { mes: 3, ano: 2027 },
};

/** Item+subitem da LC 116 (4 primeiros dígitos do cTribNac) com prazo de março. */
const SUBITENS_MARCO = new Set(['0103', '0105', '0109', '1601']);

export function inicioObrigatoriedadeIbsCbs(
  cTribNac: string,
  prazos: PrazosIbsCbs = PRAZOS_IBS_CBS,
): Competencia {
  return SUBITENS_MARCO.has(cTribNac.slice(0, 4)) ? prazos.marco : prazos.geral;
}

export function ibsCbsDevido(
  cTribNac: string,
  competencia: Competencia,
  prazos: PrazosIbsCbs = PRAZOS_IBS_CBS,
): boolean {
  return indiceMes(competencia) >= indiceMes(inicioObrigatoriedadeIbsCbs(cTribNac, prazos));
}

/** Classificação declarada pelo emitente na DPS (NT 009); a SEFIN calcula os valores. */
export type ClassificacaoIbsCbs = {
  CST: string;
  cClassTrib: string;
  /** Não informado no CST 410 (exportação imune). */
  cIndOp?: string;
};

/** Monta o input `ibsCbs` do open-nfse (layout nt009) a partir da classificação do config. */
export function montarIbsCbs(classificacao: ClassificacaoIbsCbs) {
  return {
    classificacao: { CST: classificacao.CST, cClassTrib: classificacao.cClassTrib },
    ...(classificacao.cIndOp ? { cIndOp: classificacao.cIndOp } : {}),
  };
}
