import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { mesesAnteriores } from '../src/competencia.js';
import { criarServicoDas } from '../src/das.js';
import { criarIntegraContador, type DadosDeclaracao } from '../src/integra.js';
import type { PerfilSimples } from '../src/simples.js';

const nov = { mes: 11, ano: 2026 };

type Declaracao = {
  receitaPaCompetenciaInterno: number;
  receitasBrutasAnteriores: unknown[];
  folhasSalario: unknown[];
  estabelecimentos: { atividades: { idAtividade: number }[] }[];
};
const idAtividade = (d: Declaracao) => d.estabelecimentos.at(0)?.atividades.at(0)?.idAtividade;
const pdf = Buffer.from('%PDF-1.4 teste').toString('base64');

function montar(perfil: PerfilSimples = { anexo: 'V', folhaMensal: 3000 }) {
  const pasta = mkdtempSync(join(tmpdir(), 'das-'));
  const enviados: DadosDeclaracao[] = [];
  const integra = {
    ambiente: 'demonstracao' as const,
    cnpj: '00000000000100',
    declarar: async (d: DadosDeclaracao) => {
      enviados.push(d);
      return {
        declaracao: {
          idDeclaracao: '00000000202611001',
          dataHoraTransmissao: '20261210150000',
          valoresDevidos: [
            { codigoTributo: 1001, valor: 100.5 },
            { codigoTributo: 1006, valor: 499.5 },
          ],
          declaracao: pdf,
          recibo: pdf,
        },
        mensagens: ['[Sucesso-PGDASD] ok'],
      };
    },
    gerarDas: async () => ({
      pdf,
      detalhamentoDas: {
        periodoApuracao: '202611',
        numeroDocumento: '07202633400000001',
        dataVencimento: '20261221',
        valores: { principal: 600, multa: 0, juros: 0, total: 600 },
      },
    }),
  };
  const meses = mesesAnteriores(nov).map((competencia, i) => ({
    competencia,
    receita: 1000 * (i + 1),
  }));
  const das = criarServicoDas({
    nfse: {
      calcularDas: async () => ({
        rbt12: 78_000,
        fatorR: 0.46,
        anexo: 'III' as const,
        aliquotaEfetiva: 0.06,
        valor: 600,
        vencimento: new Date(2026, 11, 20),
        receitaMes: 10_000,
        meses,
      }),
    },
    perfil,
    pastaSaida: pasta,
    integra,
  });
  return { das, enviados, pasta };
}

test('prévia simula sem transmitir, com receitas, folha e atividade do perfil', async () => {
  const { das, enviados } = montar();
  const p = await das.previa(nov);
  expect(p.totalSerpro).toBe(600);
  const [d] = enviados;
  expect(d?.indicadorTransmissao).toBe(false);
  expect(d?.pa).toBe(202611);
  const decl = d?.declaracao as Declaracao;
  expect(decl.receitaPaCompetenciaInterno).toBe(10_000);
  expect(decl.receitasBrutasAnteriores.at(0)).toEqual({
    pa: 202511,
    valorInterno: 1000,
    valorExterno: 0,
  });
  expect(decl.receitasBrutasAnteriores.at(-1)).toEqual({
    pa: 202610,
    valorInterno: 12000,
    valorExterno: 0,
  });
  expect(decl.folhasSalario.at(0)).toEqual({ pa: 202511, valor: 3000 });
  // Anexo V do perfil: atividade sujeita ao fator R, que o PGDAS-D aplica.
  expect(idAtividade(decl)).toBe(11);
});

test('declarar transmite comparando com os valores vistos e grava recibo e declaração', async () => {
  const { das, enviados } = montar({ anexo: 'III', folhaMensal: 0 });
  const vistos = [{ codigoTributo: 1006, valor: 600 }];
  const p = await das.previa(nov);
  const r = await das.declarar({ ...p, valoresDevidos: vistos });
  const d = enviados[1];
  expect(enviados[0]?.indicadorTransmissao).toBe(false);
  expect(d?.indicadorTransmissao).toBe(true);
  expect(d?.indicadorComparacao).toBe(true);
  expect(d?.valoresParaComparacao).toEqual(vistos);
  expect(idAtividade(d?.declaracao as Declaracao)).toBe(14);
  expect(r.idDeclaracao).toBe('00000000202611001');
  expect(r.recibo?.endsWith('PGDAS-D 2026-11 recibo.pdf')).toBe(true);
  expect(readFileSync(r.recibo ?? '', 'utf8')).toBe('%PDF-1.4 teste');
});

test('gerar DAS grava o PDF sem sobrescrever e formata o vencimento', async () => {
  const { das, pasta } = montar();
  const a = await das.gerarDas(nov);
  const b = await das.gerarDas(nov);
  expect(a.pdfPath).toBe(join(pasta, 'DAS 2026-11.pdf'));
  expect(b.pdfPath).toBe(join(pasta, 'DAS 2026-11 (2).pdf'));
  expect(existsSync(b.pdfPath ?? '')).toBe(true);
  expect(a.vencimento).toBe('21/12/2026');
  expect(a.valores.total).toBe(600);
});

test('cliente da Integra monta o pedido e lê dados em JSON dentro do JSON', async () => {
  const pedidos: { url: string; corpo: Record<string, never>; auth: string }[] = [];
  const integra = criarIntegraContador(async (url, init) => {
    pedidos.push({
      url: String(url),
      corpo: JSON.parse(String(init?.body)),
      auth: ((init as RequestInit).headers as Record<string, string>).Authorization ?? '',
    });
    return new Response(
      JSON.stringify({
        status: '200',
        dados: JSON.stringify([{ pdf, detalhamentoDas: { dataVencimento: '20261221' } }]),
        mensagens: [{ codigo: '[Sucesso-PGDASD]', texto: 'ok' }],
      }),
    );
  });
  const das = await integra.gerarDas('202611');
  expect(das.pdf).toBe(pdf);
  const [p] = pedidos;
  expect(p?.url).toMatch(/integra-contador-trial\/v1\/Emitir$/);
  expect(p?.auth).toMatch(/^Bearer /);
  expect(p?.corpo.pedidoDados).toMatchObject({ idSistema: 'PGDASD', idServico: 'GERARDAS12' });
  const pedido = p?.corpo.pedidoDados as unknown as { dados: string };
  expect(JSON.parse(pedido.dados)).toEqual({ periodoApuracao: '202611' });
});

test('cliente da Integra transforma recusa em erro com as mensagens', async () => {
  const integra = criarIntegraContador(
    async () =>
      new Response(
        JSON.stringify({
          status: 400,
          dados: null,
          mensagens: [
            {
              codigo: '[EntradaIncorreta-PGDASD-MSG_ISN_036]',
              texto: 'O Json contém dados inválidos',
            },
          ],
        }),
        { status: 400 },
      ),
  );
  await expect(integra.gerarDas('202611')).rejects.toThrow('MSG_ISN_036');
});

test('declarar recusa receita sem valores devidos na simulação', async () => {
  const { das, enviados } = montar();
  const p = await das.previa(nov);
  await expect(das.declarar({ ...p, valoresDevidos: [] })).rejects.toThrow('Nada foi transmitido');
  expect(enviados).toHaveLength(1);
});

test('meses antes do início de atividade ficam fora da declaração', async () => {
  const { das, enviados } = montar({
    anexo: 'III',
    folhaMensal: 0,
    inicioAtividade: { ano: 2026, mes: 8 },
  });
  await das.previa(nov);
  const decl = enviados[0]?.declaracao as Declaracao;
  expect(decl.receitasBrutasAnteriores).toEqual([
    { pa: 202608, valorInterno: 10000, valorExterno: 0 },
    { pa: 202609, valorInterno: 11000, valorExterno: 0 },
    { pa: 202610, valorInterno: 12000, valorExterno: 0 },
  ]);
  expect(decl.folhasSalario).toHaveLength(3);
});
