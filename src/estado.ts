import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DpsCounter, DpsCounterScope, PendingEvent, RetryStore } from 'open-nfse';
import { escreverJsonAtomico, filaDe } from './arquivos.js';
import { type Competencia, mesmaCompetencia } from './competencia.js';

export type NotaRegistrada = {
  chaveAcesso: string;
  competencia: Competencia;
  /** null quando a nota veio ilegível do ADN: vale como existente para todos os clientes. */
  tomadorCnpj: string | null;
  valor: number;
  xmlPath: string;
  pdfPath: string | null;
  origem: 'mcp' | 'adn';
  situacao: 'autorizada' | 'autorizada-ilegivel' | 'cancelada';
};

export type Registro = ReturnType<typeof criarRegistro>;

async function lerJson<T>(caminho: string, vazio: T, reviver?: (k: string, v: unknown) => unknown) {
  try {
    return JSON.parse(await readFile(caminho, 'utf8'), reviver) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return vazio;
    throw e;
  }
}

export type ContadorDps = DpsCounter & {
  /** Sobe o último nDPS do escopo para pelo menos n (nunca baixa): números já usados vistos no ADN. */
  garantirMinimo(escopo: DpsCounterScope, n: number): Promise<void>;
};

export function criarContadorEmArquivo(pasta: string): ContadorDps {
  const caminho = join(pasta, 'dps-counter.json');
  const emFila = filaDe(caminho);
  const chaveDe = (escopo: DpsCounterScope) => `${escopo.emitenteCnpj}:${escopo.serie}`;
  return {
    next: (escopo) =>
      emFila(async () => {
        const mapa = await lerJson<Record<string, number>>(caminho, {});
        const chave = chaveDe(escopo);
        const proximo = (mapa[chave] ?? 0) + 1;
        await escreverJsonAtomico(caminho, { ...mapa, [chave]: proximo });
        return String(proximo);
      }),
    garantirMinimo: (escopo, n) =>
      emFila(async () => {
        const mapa = await lerJson<Record<string, number>>(caminho, {});
        const chave = chaveDe(escopo);
        if ((mapa[chave] ?? 0) >= n) return;
        await escreverJsonAtomico(caminho, { ...mapa, [chave]: n });
      }),
  };
}

const CAMPOS_DATA = new Set(['firstAttemptAt', 'lastAttemptAt', 'notBefore']);

export function criarRetryStoreEmArquivo(pasta: string): RetryStore {
  const caminho = join(pasta, 'retry-store.json');
  const emFila = filaDe(caminho);
  const ler = () =>
    lerJson<PendingEvent[]>(caminho, [], (k, v) =>
      CAMPOS_DATA.has(k) && typeof v === 'string' ? new Date(v) : v,
    );
  return {
    save: (entrada) =>
      emFila(async () => {
        const atuais = (await ler()).filter((e) => e.id !== entrada.id);
        await escreverJsonAtomico(caminho, [...atuais, entrada]);
      }),
    list: () => emFila(ler),
    delete: (id) =>
      emFila(async () => {
        await escreverJsonAtomico(
          caminho,
          (await ler()).filter((e) => e.id !== id),
        );
      }),
  };
}

const VERSAO_NSU = 2;

export function criarRegistro(pasta: string) {
  const notas = join(pasta, 'notas.json');
  const nsu = join(pasta, 'nsu.json');
  const emFila = filaDe(notas);
  const todas = () => lerJson<NotaRegistrada[]>(notas, []);
  return {
    todas,
    listar: async (c: Competencia) =>
      (await todas()).filter((n) => mesmaCompetencia(n.competencia, c)),
    adicionar: (n: NotaRegistrada) =>
      emFila(async () => {
        const atuais = await todas();
        if (atuais.some((a) => a.chaveAcesso === n.chaveAcesso)) return;
        await escreverJsonAtomico(notas, [...atuais, n]);
      }),
    // Cursor de versão anterior relê o ADN do zero uma vez: a releitura acerta o contador de nDPS e
    // limpa o PDF sem marca d'água das canceladas. adicionar ignora nota repetida.
    ultimoNsu: async () => {
      const r = await lerJson<{ ultimoNsu: number; versao?: number }>(nsu, { ultimoNsu: 0 });
      return r.versao === VERSAO_NSU ? r.ultimoNsu : 0;
    },
    salvarUltimoNsu: (n: number) => escreverJsonAtomico(nsu, { ultimoNsu: n, versao: VERSAO_NSU }),
    buscar: async (chave: string) => (await todas()).find((n) => n.chaveAcesso === chave),
    atualizar: (chave: string, mudanca: Partial<Pick<NotaRegistrada, 'pdfPath' | 'situacao'>>) =>
      emFila(async () => {
        const atuais = await todas();
        await escreverJsonAtomico(
          notas,
          atuais.map((n) => (n.chaveAcesso === chave ? { ...n, ...mudanca } : n)),
        );
      }),
  };
}
