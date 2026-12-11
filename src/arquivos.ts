import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';

export async function escreverJsonAtomico(caminho: string, dado: unknown): Promise<void> {
  await mkdir(dirname(caminho), { recursive: true });
  const tmp = `${caminho}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(dado, null, 2), { mode: 0o600 });
  await rename(tmp, caminho);
}

export async function gravar(caminho: string, conteudo: string | Buffer): Promise<void> {
  await mkdir(dirname(caminho), { recursive: true });
  await writeFile(caminho, conteudo);
}

/** Caminho em pasta com o nome dado, ou com (2), (3)... se já existir: não sobrescreve PDF antigo. */
export function caminhoLivre(pasta: string, nome: string): string {
  const ext = extname(nome);
  const base = nome.slice(0, nome.length - ext.length);
  for (let i = 1; ; i++) {
    const p = join(pasta, i === 1 ? nome : `${base} (${i})${ext}`);
    if (!existsSync(p)) return p;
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

// Uma fila por arquivo no processo inteiro: remontar os serviços (config ou certificado novo) não
// pode criar uma segunda fila sobre o mesmo arquivo enquanto a montagem anterior ainda grava nele.
const filas = new Map<string, ReturnType<typeof fila>>();

export function filaDe(caminho: string): ReturnType<typeof fila> {
  const chave = resolve(caminho);
  let f = filas.get(chave);
  if (!f) {
    f = fila();
    filas.set(chave, f);
  }
  return f;
}
