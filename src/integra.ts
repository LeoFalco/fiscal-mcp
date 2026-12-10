/**
 * Cliente da API Integra Contador do SERPRO, só no ambiente de demonstração: ele devolve sempre a
 * mesma resposta fictícia, qualquer que seja o pedido. Produção pede autenticação mTLS com consumer
 * key e secret, ainda não feita.
 */

const DEMONSTRACAO = {
  base: 'https://gateway.apiserpro.serpro.gov.br/integra-contador-trial/v1',
  // Token público da documentação do ambiente de demonstração.
  token: '06aef429-a981-3ec5-a1f8-71d38d86481e',
  // O ambiente de demonstração só conhece este contribuinte fictício.
  cnpj: '00000000000100',
};

export type ValorDevido = { codigoTributo: number; valor: number };

export type DeclaracaoTransmitida = {
  idDeclaracao: string;
  dataHoraTransmissao: string;
  valoresDevidos: ValorDevido[];
  declaracao: string | null;
  recibo: string | null;
};

export type DasGerado = {
  pdf: string;
  detalhamentoDas: {
    periodoApuracao: string;
    numeroDocumento: string;
    dataVencimento: string;
    valores: { principal: number; multa: number; juros: number; total: number };
  };
};

export type DadosDeclaracao = {
  pa: number;
  indicadorTransmissao: boolean;
  indicadorComparacao: boolean;
  declaracao: Record<string, unknown>;
  valoresParaComparacao?: ValorDevido[];
};

export type IntegraContador = ReturnType<typeof criarIntegraContador>;

type Mensagem = { codigo?: string; texto?: string };

export function criarIntegraContador(fetcher: typeof fetch = fetch) {
  const { base, token, cnpj } = DEMONSTRACAO;

  async function chamar(operacao: 'Declarar' | 'Emitir', idServico: string, dados: unknown) {
    const quem = { numero: cnpj, tipo: 2 };
    const r = await fetcher(`${base}/${operacao}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contratante: quem,
        autorPedidoDados: quem,
        contribuinte: quem,
        pedidoDados: {
          idSistema: 'PGDASD',
          idServico,
          versaoSistema: '1.0',
          dados: JSON.stringify(dados),
        },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const texto = await r.text();
    let corpo: { status?: number | string; dados?: string | null; mensagens?: Mensagem[] };
    try {
      corpo = JSON.parse(texto);
    } catch {
      throw new Error(`O SERPRO respondeu ${r.status} sem JSON: ${texto.slice(0, 200)}`);
    }
    const mensagens = (corpo.mensagens ?? []).map((m) =>
      `${m.codigo ?? ''} ${m.texto ?? ''}`.trim(),
    );
    if (!r.ok || Number(corpo.status) !== 200 || !corpo.dados) {
      throw new Error(
        `O SERPRO recusou ${idServico} (HTTP ${r.status}): ${mensagens.join('; ') || 'sem mensagem'}`,
      );
    }
    return { dados: JSON.parse(corpo.dados) as unknown, mensagens };
  }

  return {
    ambiente: 'demonstracao' as const,
    cnpj,
    async declarar(dados: DadosDeclaracao) {
      const r = await chamar('Declarar', 'TRANSDECLARACAO11', { cnpjCompleto: cnpj, ...dados });
      return { declaracao: r.dados as DeclaracaoTransmitida, mensagens: r.mensagens };
    },
    async gerarDas(periodoApuracao: string): Promise<DasGerado> {
      const r = await chamar('Emitir', 'GERARDAS12', { periodoApuracao });
      const [das] = r.dados as DasGerado[];
      if (!das) throw new Error('O SERPRO não devolveu nenhum DAS para o período.');
      return das;
    },
  };
}
