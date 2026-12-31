import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // O teste de integração usa um SQLite temporário; arquivos isolados evitam compartilhar conexão.
    fileParallelism: false,
    reporters: ['default'],
  },
});
