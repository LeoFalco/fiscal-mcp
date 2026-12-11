import './fuso.js';

export type Competencia = { mes: number; ano: number };

export function competenciaDeData(d: Date): Competencia {
  return { mes: d.getMonth() + 1, ano: d.getFullYear() };
}

/** Meses desde o ano zero: compara e subtrai competências. */
export function indiceMes(c: Competencia): number {
  return c.ano * 12 + c.mes;
}

export function parseCompetencia(texto: string, hoje: Date): Competencia {
  const m = /^(\d{2})\/(\d{4})$/.exec(texto.trim());
  const mes = Number(m?.[1]);
  const ano = Number(m?.[2]);
  if (!m || mes < 1 || mes > 12) {
    throw new Error(`Competência inválida: "${texto}". Use MM/AAAA, por exemplo 12/2026.`);
  }
  if (indiceMes({ mes, ano }) > indiceMes(competenciaDeData(hoje))) {
    throw new Error(`Competência futura: ${texto}. Use no máximo o mês atual.`);
  }
  return { mes, ano };
}

export function formatarCompetencia(c: Competencia): string {
  return `${String(c.mes).padStart(2, '0')}/${c.ano}`;
}

export function mesAnterior(hoje: Date): Competencia {
  return competenciaDeData(new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1));
}

/** Os 12 meses antes de c, do mais antigo ao mais recente. */
export function mesesAnteriores(c: Competencia): Competencia[] {
  return Array.from({ length: 12 }, (_, i) =>
    competenciaDeData(new Date(c.ano, c.mes - 13 + i, 1)),
  );
}

/** AAAAMM, como o PGDAS-D usa. */
export function aaaamm(c: Competencia): string {
  return `${c.ano}${String(c.mes).padStart(2, '0')}`;
}

export function mesmaCompetencia(a: Competencia, b: Competencia): boolean {
  return a.mes === b.mes && a.ano === b.ano;
}
