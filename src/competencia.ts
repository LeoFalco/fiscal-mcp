export type Competencia = { mes: number; ano: number };

const MESES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

export function competenciaDeData(d: Date): Competencia {
  return { mes: d.getMonth() + 1, ano: d.getFullYear() };
}

export function parseCompetencia(texto: string, hoje: Date): Competencia {
  const m = /^(\d{2})\/(\d{4})$/.exec(texto.trim());
  const mes = Number(m?.[1]);
  const ano = Number(m?.[2]);
  if (!m || mes < 1 || mes > 12) {
    throw new Error(`Competência inválida: "${texto}". Use MM/AAAA, por exemplo 12/2026.`);
  }
  const atual = competenciaDeData(hoje);
  if (ano * 12 + mes > atual.ano * 12 + atual.mes) {
    throw new Error(`Competência futura: ${texto}. Só dá para emitir até o mês atual.`);
  }
  return { mes, ano };
}

export function formatarCompetencia(c: Competencia): string {
  return `${String(c.mes).padStart(2, '0')}/${c.ano}`;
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

export function nomeDoPdf(
  modelo: string,
  dados: { numero: string; cliente: string; competencia: Competencia },
): string {
  const { mes, ano } = dados.competencia;
  const valores: Record<string, string> = {
    numero: dados.numero,
    cliente: dados.cliente,
    AAAA: String(ano),
    MM: String(mes).padStart(2, '0'),
    Mmm: MESES[mes - 1] ?? '',
  };
  return modelo.replace(/\{(numero|cliente|AAAA|MM|Mmm)\}/g, (_, k: string) => valores[k] ?? '');
}
