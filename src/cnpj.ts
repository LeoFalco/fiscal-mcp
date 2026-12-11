/** O que a Receita publica do CNPJ e serve ao onboarding; tudo opcional, porque a consulta pode falhar. */
export interface DadosCnpj {
  razaoSocial?: string;
  codMunicipio?: string;
  optanteSimples?: boolean;
  cnae?: string;
  /** AAAA-MM, só quando a empresa tem menos de 1 ano: é quando o RBT12 precisa dele. */
  inicioAtividade?: string;
  /** Anexo sugerido pelo CNAE; sem sugestão para CNAE fora da lista. */
  anexo?: 'III' | 'V';
}

export type ConsultarCnpj = (cnpj: string) => Promise<DadosCnpj>;

// TI e consultoria: Anexo V, que o fator R leva ao III (LC 123, art. 18, §5-I e §5-M).
// shortcut: só os CNAEs de TI e consultoria; outros ficam sem sugestão, ampliar se aparecer usuário de outra área.
const CNAES_ANEXO_V = new Set([
  '6201501',
  '6201502',
  '6202300',
  '6203100',
  '6204000',
  '6209100',
  '6311900',
  '6319400',
  '7020400',
]);

/** Interpreta a resposta da BrasilAPI (api/cnpj/v1); separada do fetch para ser testável. */
export function lerBrasilApi(j: Record<string, unknown>, agora: Date): DadosCnpj {
  const cnae = j.cnae_fiscal ? String(j.cnae_fiscal).padStart(7, '0') : undefined;
  const inicio = typeof j.data_inicio_atividade === 'string' ? j.data_inicio_atividade : '';
  const umAnoAtras = new Date(agora.getFullYear() - 1, agora.getMonth(), 1);
  const recente =
    /^\d{4}-\d{2}/.test(inicio) && new Date(`${inicio.slice(0, 7)}-01T00:00:00`) > umAnoAtras;
  return {
    razaoSocial: typeof j.razao_social === 'string' ? j.razao_social : undefined,
    codMunicipio: j.codigo_municipio_ibge ? String(j.codigo_municipio_ibge) : undefined,
    optanteSimples: typeof j.opcao_pelo_simples === 'boolean' ? j.opcao_pelo_simples : undefined,
    cnae,
    inicioAtividade: recente ? inicio.slice(0, 7) : undefined,
    anexo: cnae && CNAES_ANEXO_V.has(cnae) ? 'V' : undefined,
  };
}

/** Consulta pública e gratuita, sem chave; o onboarding segue sem ela se falhar. */
export async function consultarBrasilApi(cnpj: string): Promise<DadosCnpj> {
  const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj.replace(/\D/g, '')}`, {
    // A BrasilAPI responde 403 ao User-Agent padrão do fetch do Node.
    headers: { 'user-agent': 'fiscal-mcp' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`BrasilAPI respondeu ${r.status}`);
  return lerBrasilApi((await r.json()) as Record<string, unknown>, new Date());
}
