import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

function vivo(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Trava exclusiva entre processos (cada sessão do Claude Code sobe seu próprio MCP) e dentro do
 * mesmo processo. Trava de processo que já morreu é retomada.
 */
export async function comTrava<T>(caminho: string, tarefa: () => Promise<T>): Promise<T> {
  // O PID de um processo que caiu pode ser reaproveitado por outro programa: o caminho deixa apagar à mão.
  const ocupada = () =>
    new Error(
      `Outra operação fiscal está em andamento. Espere ela terminar e tente de novo. ` +
        `Se nenhuma estiver em andamento, apague ${caminho}.`,
    );
  await mkdir(dirname(caminho), { recursive: true });
  for (let tentativa = 0; ; tentativa++) {
    try {
      const f = await open(caminho, 'wx');
      await f.writeFile(String(process.pid));
      await f.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tentativa > 0) {
        throw ocupada();
      }
      const dono = Number(await readFile(caminho, 'utf8').catch(() => 'NaN'));
      if (Number.isFinite(dono) && vivo(dono)) {
        throw ocupada();
      }
      // shortcut: duas sessões retomando a mesma trava morta no mesmo instante podem entrar juntas; trocar por trava do SO se houver muitas sessões.
      await rm(caminho, { force: true });
    }
  }
  try {
    return await tarefa();
  } finally {
    await rm(caminho, { force: true });
  }
}
