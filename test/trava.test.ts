import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { comTrava } from '../src/trava.js';

const trava = () => join(mkdtempSync(join(tmpdir(), 'trava-')), 'emissao.lock');

test('trava de processo morto é retomada e apagada no fim', async () => {
  const caminho = trava();
  // Um filho que já terminou: o PID dele não está mais vivo.
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  writeFileSync(caminho, String(pid));
  let rodou = false;
  await comTrava(caminho, async () => {
    rodou = true;
  });
  expect(rodou).toBe(true);
  expect(existsSync(caminho)).toBe(false);
});

test('trava de processo vivo recusa e não roda a tarefa', async () => {
  const caminho = trava();
  writeFileSync(caminho, String(process.pid));
  let rodou = false;
  await expect(
    comTrava(caminho, async () => {
      rodou = true;
    }),
  ).rejects.toThrow(/Outra operação fiscal está em andamento/);
  expect(rodou).toBe(false);
  expect(existsSync(caminho)).toBe(true);
});
