import Redis from 'ioredis';

/**
 * Cache opcional em Redis para as leituras mais pesadas da API.
 * Sem REDIS_URL (ou com o Redis indisponível), tudo funciona normalmente sem cache.
 * A invalidação é por versão: cada nova coleta incrementa `cl:ver`, invalidando todas as chaves de uma vez.
 */
const REDIS_URL = (process.env.REDIS_URL ?? '').trim();
const PREFIX = 'cobra-light:';
const TTL_SECONDS = Math.max(5, Number(process.env.CACHE_TTL_SECONDS ?? 20));

let client: Redis | null = null;
if (REDIS_URL) {
  client = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5000,
    enableOfflineQueue: false,
    lazyConnect: true,
  });
  client.on('error', (error) => {
    // Loga uma vez por mudança de estado para não poluir a saída.
    if (error.message.includes('ECONNREFUSED') || error.message.includes('Connection is closed')) return;
    console.warn('[cobra-light] Redis:', error.message);
  });
  void client.connect().catch((error) => {
    console.warn('[cobra-light] Redis indisponível, seguindo sem cache:', error instanceof Error ? error.message : error);
  });
}

function ready(): boolean {
  return Boolean(client && client.status === 'ready');
}

async function version(): Promise<string> {
  if (!ready()) return '0';
  try {
    return (await client!.get(`${PREFIX}ver`)) ?? '0';
  } catch {
    return '0';
  }
}

export async function cachedJson<T>(key: string, loader: () => Promise<T>): Promise<T> {
  if (!ready()) return loader();
  const fullKey = `${PREFIX}${await version()}:${key}`;
  try {
    const hit = await client!.get(fullKey);
    if (hit) return JSON.parse(hit) as T;
  } catch {
    /* cache miss ou falha: recalcula */
  }
  const data = await loader();
  try {
    await client!.set(fullKey, JSON.stringify(data), 'EX', TTL_SECONDS);
  } catch {
    /* ignore */
  }
  return data;
}

export async function invalidateCache(): Promise<void> {
  if (!ready()) return;
  try {
    await client!.incr(`${PREFIX}ver`);
  } catch {
    /* ignore */
  }
}

export async function closeCache(): Promise<void> {
  try {
    client?.disconnect();
  } catch {
    /* ignore */
  }
  client = null;
}

export function cacheStatus(): 'redis' | 'off' {
  return ready() ? 'redis' : 'off';
}
