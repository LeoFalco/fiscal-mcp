import { expect, test } from 'vitest';
import { clientePreguicoso } from '../src/nfse/preguicoso.js';

test('erro do certificado aparece na chamada, não na subida', async () => {
  let criacoes = 0;
  const c = clientePreguicoso(async () => {
    criacoes++;
    throw new Error('Senha do certificado não encontrada no Keychain');
  });
  expect(criacoes).toBe(0);
  await expect(c.fetchByNsu({ ultimoNsu: 0 })).rejects.toThrow('Senha do certificado');
  await expect(c.replayPendingEvents()).rejects.toThrow('Senha do certificado');
  expect(criacoes).toBe(2);
});

test('cria o cliente uma vez só quando dá certo', async () => {
  let criacoes = 0;
  const real = { fetchByNsu: async () => 'ok' } as never;
  const c = clientePreguicoso(async () => {
    criacoes++;
    return real;
  });
  await c.fetchByNsu({ ultimoNsu: 0 });
  await c.fetchByNsu({ ultimoNsu: 0 });
  expect(criacoes).toBe(1);
});
