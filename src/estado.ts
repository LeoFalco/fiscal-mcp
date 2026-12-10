import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DpsCounter, PendingEvent, RetryStore } from 'open-nfse';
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

export async function escreverJsonAtomico(caminho: string, dado: unknown): Promise<void> {
  await mkdir(dirname(caminho), { recursive: true });
  const tmp = `${caminho}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(dado, null, 2), { mode: 0o600 });
  await rename(tmp, caminho);
}

async function lerJson<T>(caminho: string, vazio: T, reviver?: (k: string, v: unknown) => unknown) {
  try {
    return JSON.parse(await readFile(caminho, 'utf8'), reviver) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return vazio;
    throw e;
  }
}

/**
 * Serializa leitura-modificação-escrita de um arquivo dentro do processo.
 * shortcut: duas sessões gravando no mesmo milissegundo perdem uma das escritas (a nota volta pelo
 * ADN); trocar por trava entre processos se o uso passar a ter muitas sessões em paralelo.
 */
function fila() {
  let cauda: Promise<unknown> = Promise.resolve();
  return <T>(tarefa: () => Promise<T>): Promise<T> => {
    const r = cauda.then(tarefa);
    cauda = r.catch(() => undefined);
    return r;
  };
}

export function criarContadorEmArquivo(pasta: string): DpsCounter {
  const caminho = join(pasta, 'dps-counter.json');
  const emFila = fila();
  return {
    next: (escopo) =>
      emFila(async () => {
        const mapa = await lerJson<Record<string, number>>(caminho, {});
        const chave = `${escopo.emitenteCnpj}:${escopo.serie}`;
        const proximo = (mapa[chave] ?? 0) + 1;
        await escreverJsonAtomico(caminho, { ...mapa, [chave]: proximo });
        return String(proximo);
      }),
  };
}

const CAMPOS_DATA = new Set(['firstAttemptAt', 'lastAttemptAt', 'notBefore']);

export function criarRetryStoreEmArquivo(pasta: string): RetryStore {
  const caminho = join(pasta, 'retry-store.json');
  const emFila = fila();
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

export function criarRegistro(pasta: string) {
  const notas = join(pasta, 'notas.json');
  const nsu = join(pasta, 'nsu.json');
  const emFila = fila();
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
    // Cursor gravado antes de os eventos de cancelamento serem lidos pulou todos eles: relê do zero
    // uma vez. adicionar ignora nota repetida, então a releitura só acrescenta os cancelamentos.
    ultimoNsu: async () => {
      const r = await lerJson<{ ultimoNsu: number; eventos?: boolean }>(nsu, { ultimoNsu: 0 });
      return r.eventos ? r.ultimoNsu : 0;
    },
    salvarUltimoNsu: (n: number) => escreverJsonAtomico(nsu, { ultimoNsu: n, eventos: true }),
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
