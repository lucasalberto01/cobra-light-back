import fs from 'node:fs';
import path from 'node:path';

/**
 * Carrega o arquivo .env da raiz do projeto (se existir) antes dos módulos que leem
 * variáveis de ambiente. Usa o leitor nativo do Node (sem dependência externa).
 * Variáveis já definidas no processo têm prioridade e não são sobrescritas.
 */
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch (error) {
    console.warn('[cobra-light] não foi possível ler .env:', error instanceof Error ? error.message : error);
  }
}
