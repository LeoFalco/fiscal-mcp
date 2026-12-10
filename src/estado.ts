import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DpsCounter, PendingEvent, RetryStore } from 'open-nfse';
import { type Competencia, mesmaCompetencia } from './competencia.js';

export type NotaRegistrada = {
  chaveAcesso: string;
  competencia: Competencia;
  tomadorCnpj: string;
  valor: number;
  xmlPath: string;
  pdfPath: string | null;
  origem: 'mcp' | 'adn';
  situacao: 'autorizada' | 'autorizada-ilegivel';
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

/** Serializa leitura-modificação-escrita de um arquivo dentro do processo. */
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
  const pendentes = join(pasta, 'pendentes.json');
  type Pendente = { competencia: Competencia; valor: number };
  const lerPendentes = () => lerJson<Record<string, Pendente>>(pendentes, {});
  const emFila = fila();
  const todas = () => lerJson<NotaRegistrada[]>(notas, []);
  return {
    listar: async (c: Competencia) =>
      (await todas()).filter((n) => mesmaCompetencia(n.competencia, c)),
    adicionar: (n: NotaRegistrada) =>
      emFila(async () => {
        const atuais = await todas();
        if (atuais.some((a) => a.chaveAcesso === n.chaveAcesso)) return;
        await escreverJsonAtomico(notas, [...atuais, n]);
      }),
    ultimoNsu: async () => (await lerJson<{ ultimoNsu: number }>(nsu, { ultimoNsu: 0 })).ultimoNsu,
    salvarUltimoNsu: (n: number) => escreverJsonAtomico(nsu, { ultimoNsu: n }),
    /** Competência e valor de cada DPS pendente, que o PendingEvent da lib não carrega. */
    salvarPendente: (id: string, p: Pendente) =>
      emFila(async () => escreverJsonAtomico(pendentes, { ...(await lerPendentes()), [id]: p })),
    pendente: async (id: string): Promise<Pendente | undefined> => (await lerPendentes())[id],
    removerPendente: (id: string) =>
      emFila(async () => {
        const { [id]: _, ...resto } = await lerPendentes();
        await escreverJsonAtomico(pendentes, resto);
      }),
  };
}
