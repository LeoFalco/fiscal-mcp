import { type Competencia, indiceMes } from './competencia.js';

export const ANEXOS = ['III', 'V'] as const;
export type Anexo = (typeof ANEXOS)[number];

export type PerfilSimples = {
  anexo: Anexo;
  /** Pró-labore mais salários e encargos do mês, para o fator R. */
  folhaMensal: number;
  /** Primeiro mês de atividade; no primeiro ano o RBT12 é proporcional (LC 123, art. 18, § 2º). */
  inicioAtividade?: Competencia;
};

/** Faixas da LC 123 (redação da LC 155/2016): teto da faixa, alíquota nominal, parcela a deduzir. */
const TABELAS: Record<Anexo, [number, number, number][]> = {
  III: [
    [180_000, 0.06, 0],
    [360_000, 0.112, 9_360],
    [720_000, 0.135, 17_640],
    [1_800_000, 0.16, 35_640],
    [3_600_000, 0.21, 125_640],
    [4_800_000, 0.33, 648_000],
  ],
  V: [
    [180_000, 0.155, 0],
    [360_000, 0.18, 4_500],
    [720_000, 0.195, 9_900],
    [1_800_000, 0.205, 17_100],
    [3_600_000, 0.23, 62_100],
    [4_800_000, 0.305, 540_000],
  ],
};

export const TETO_SIMPLES = 4_800_000;
const FATOR_R_MINIMO = 0.28;

/** Folha mensal que leva o fator R ao mínimo do Anexo III, arredondada para cima em dezenas. */
export function folhaMinimaParaAnexoIII(receitaMediaMensal: number): number {
  // Arredonda para centavos antes: 12000 × 0,28 dá 3360,0000000000005 em ponto flutuante.
  return Math.ceil(Math.round(receitaMediaMensal * FATOR_R_MINIMO * 100) / 1000) * 10;
}

export type CalculoDas = {
  rbt12: number;
  fatorR: number;
  anexo: Anexo;
  aliquotaEfetiva: number;
  valor: number;
  vencimento: Date;
};

const centavos = (v: number) => Math.round(v * 100) / 100;

/**
 * DAS estimado de um período. receitasAnteriores são os 12 meses antes de pa, do mais antigo ao
 * mais recente. Estimativa: o PGDAS-D arredonda tributo por tributo e pode diferir em centavos.
 */
export function calcularDas(params: {
  pa: Competencia;
  receitaMes: number;
  receitasAnteriores: number[];
  perfil: PerfilSimples;
}): CalculoDas {
  const { pa, receitaMes, perfil } = params;
  const rbt12 = calcularRbt12({ ...params, inicioAtividade: perfil.inicioAtividade });
  if (rbt12 === undefined) {
    throw new Error('O período é anterior ao início de atividade do config.');
  }
  if (rbt12 > TETO_SIMPLES) {
    throw new Error(
      `O RBT12 de ${rbt12} passa do teto do Simples (${TETO_SIMPLES}). Fale com o contador.`,
    );
  }
  const fatorR = rbt12 > 0 ? (perfil.folhaMensal * 12) / rbt12 : 0;
  const anexo: Anexo = perfil.anexo === 'V' && fatorR >= FATOR_R_MINIMO ? 'III' : perfil.anexo;
  const faixa = TABELAS[anexo].find(([teto]) => rbt12 <= teto);
  if (!faixa) throw new Error(`Sem faixa do Anexo ${anexo} para RBT12 de ${rbt12}.`);
  const [, nominal, deduzir] = faixa;
  const aliquotaEfetiva = rbt12 > 0 ? (rbt12 * nominal - deduzir) / rbt12 : nominal;
  return {
    rbt12,
    fatorR,
    anexo,
    aliquotaEfetiva,
    valor: centavos(receitaMes * aliquotaEfetiva),
    vencimento: diaUtil(new Date(pa.ano, pa.mes, 20)),
  };
}

/**
 * RBT12 de pa; no primeiro ano de atividade, proporcional (média dos meses de atividade × 12).
 * undefined quando pa é anterior ao início de atividade.
 */
export function calcularRbt12(params: {
  pa: Competencia;
  receitaMes: number;
  receitasAnteriores: number[];
  inicioAtividade?: Competencia;
}): number | undefined {
  const { pa, receitaMes, receitasAnteriores, inicioAtividade: inicio } = params;
  const meses = inicio ? indiceMes(pa) - indiceMes(inicio) : 12;
  if (meses < 0) return undefined;
  if (meses === 0) return centavos(receitaMes * 12);
  if (meses < 12) return centavos((somar(receitasAnteriores.slice(-meses)) / meses) * 12);
  return centavos(somar(receitasAnteriores));
}

function somar(valores: number[]): number {
  return valores.reduce((s, v) => s + v, 0);
}

/** Sábado e domingo passam para segunda. shortcut: feriado não entra; o PDF do DAS traz a data certa. */
function diaUtil(d: Date): Date {
  const dia = d.getDay();
  if (dia === 6) return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 2);
  if (dia === 0) return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  return d;
}
