import { afterEach, expect, test } from 'vitest';

const original = process.env.TZ;
afterEach(() => {
  process.env.TZ = original;
});

test('o MCP fixa o fuso de Brasília, para a competência não mudar de mês fora dele', async () => {
  process.env.TZ = 'America/Manaus';
  expect(new Date('2027-03-01T00:00:00-03:00').getMonth()).toBe(1);
  await import('../src/fuso.js');
  expect(process.env.TZ).toBe('America/Sao_Paulo');
  expect(new Date('2027-03-01T00:00:00-03:00').getMonth()).toBe(2);
});
