import { defineConfig } from 'vitest/config';

// Fuso de Brasília, para os testes de data pegarem erro de UTC também na CI.
process.env.TZ = 'America/Sao_Paulo';

export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
