import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { aaaamm, type Competencia, mesesAnteriores } from './competencia.js';
import type { Config } from './config.js';
import type { IntegraContador } from './integra.js';
import { caminhoLivre, type ServicoNfse } from './nfse/servico.js';

/** idAtividade do PGDAS-D: serviços sem retenção de ISS, ISS devido ao próprio município. */
const ATIVIDADE = { III: 14, V: 11 } as const;

export type ServicoDas = ReturnType<typeof criarServicoDas>;

export function criarServicoDas(deps: {
  nfse: Pick<ServicoNfse, 'calcularDas'>;
  config: Config;
  integra: IntegraContador;
}) {
  const { nfse, config, integra } = deps;

  async function corpo(c: Competencia, receitaMes: number, anteriores: number[]) {
    const perfil = config.simples;
    if (!perfil) throw new Error('Falta o perfil do Simples no config.');
    const inicio = perfil.inicioAtividade;
    // Meses antes do início de atividade não existem para o PGDAS-D.
    const meses = mesesAnteriores(c)
      .map((m, i) => ({ pa: Number(aaaamm(m)), receita: anteriores[i] ?? 0 }))
      .filter((m) => !inicio || m.pa >= Number(aaaamm(inicio)));
    return {
      pa: Number(aaaamm(c)),
      declaracao: {
        tipoDeclaracao: 1,
        receitaPaCompetenciaInterno: receitaMes,
        receitaPaCompetenciaExterno: 0,
        receitasBrutasAnteriores: meses.map((m) => ({
          pa: m.pa,
          valorInterno: m.receita,
          valorExterno: 0,
        })),
        folhasSalario: meses.map((m) => ({ pa: m.pa, valor: perfil.folhaMensal })),
        estabelecimentos: [
          {
            cnpjCompleto: integra.cnpj,
            atividades: [
              {
                idAtividade: ATIVIDADE[perfil.anexo],
                valorAtividade: receitaMes,
                receitasAtividade: [{ valor: receitaMes }],
              },
            ],
          },
        ],
      },
    };
  }

  async function gravarPdf(nome: string, base64: string | null): Promise<string | null> {
    if (!base64) return null;
    const caminho = caminhoLivre(config.pastaSaida, nome);
    await mkdir(dirname(caminho), { recursive: true });
    await writeFile(caminho, Buffer.from(base64, 'base64'));
    return caminho;
  }

  const rotulo = (c: Competencia) => `${c.ano}-${String(c.mes).padStart(2, '0')}`;

  /** Cálculo local e simulação no SERPRO (indicadorTransmissao false): nada é transmitido. */
  async function previa(c: Competencia) {
    const calculo = await nfse.calcularDas(c);
    const dados = await corpo(c, calculo.receitaMes, calculo.receitasAnteriores);
    const { declaracao } = await integra.declarar({
      ...dados,
      indicadorTransmissao: false,
      indicadorComparacao: false,
    });
    const valoresDevidos = declaracao.valoresDevidos ?? [];
    return {
      ambiente: integra.ambiente,
      competencia: c,
      calculo,
      dados,
      valoresDevidos,
      totalSerpro: Math.round(valoresDevidos.reduce((s, v) => s + v.valor, 0) * 100) / 100,
    };
  }

  /**
   * Transmite exatamente o pedido simulado na prévia que o usuário aceitou, comparando com os
   * valores que ele viu: o SERPRO recusa se o cálculo dele mudar no meio.
   */
  async function declarar(p: Awaited<ReturnType<typeof previa>>) {
    const c = p.competencia;
    if (p.calculo.receitaMes > 0 && p.valoresDevidos.length === 0) {
      throw new Error(
        'A simulação do SERPRO não trouxe valores devidos para uma receita maior que zero: sem eles ' +
          'não há como garantir que o transmitido é o que foi mostrado. Nada foi transmitido.',
      );
    }
    const { declaracao, mensagens } = await integra.declarar({
      ...p.dados,
      indicadorTransmissao: true,
      indicadorComparacao: p.valoresDevidos.length > 0,
      ...(p.valoresDevidos.length > 0 ? { valoresParaComparacao: p.valoresDevidos } : {}),
    });
    return {
      idDeclaracao: declaracao.idDeclaracao,
      recibo: await gravarPdf(`PGDAS-D ${rotulo(c)} recibo.pdf`, declaracao.recibo),
      declaracao: await gravarPdf(`PGDAS-D ${rotulo(c)} declaração.pdf`, declaracao.declaracao),
      mensagens,
    };
  }

  async function gerarDas(c: Competencia) {
    const das = await integra.gerarDas(aaaamm(c));
    const d = das.detalhamentoDas;
    const v = d.dataVencimento;
    return {
      pdfPath: await gravarPdf(`DAS ${rotulo(c)}.pdf`, das.pdf),
      numeroDocumento: d.numeroDocumento,
      vencimento: `${v.slice(6, 8)}/${v.slice(4, 6)}/${v.slice(0, 4)}`,
      valores: d.valores,
    };
  }

  return { ambiente: integra.ambiente, previa, declarar, gerarDas };
}
