import { expect, test } from 'vitest';
import { versao } from '../src/versao.js';

test('fumaça', () => {
  expect(1 + 1).toBe(2);
  expect(versao).toBe('0.1.0');
});
