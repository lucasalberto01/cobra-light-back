import './env';
import express, { type NextFunction, type Request, type Response } from 'express';
import compression from 'compression';
import cors from 'cors';
import { db, getSetting, setSetting } from './db';
import { ApiError } from './errors';
import { getGeoIndex } from './geo-index';
import {
  getDiff,
  getEvents,
  getOccurrenceDetail,
  getOccurrences,
  getOverview,
  getRegionDetail,
  getRegions,
  getSeries,
  getSnapshotOptions,
  getSystemInfo,
  getThresholds,
} from './analytics';
import { getGeoStats } from './collector';
import { getCollectorState, startScheduler, stopScheduler, triggerManual, updateInterval } from './scheduler';
import { subscribe } from './bus';
import { validateThresholds, DEFAULT_THRESHOLDS } from '../shared/impact';
import { getLatestSnapshot } from './repo';
import { getAdminToken, isAdmin, requireAdmin } from './auth';

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '0.0.0.0';
const APP_VERSION = '1.0.0';
const app = express();
app.disable('x-powered-by');

// CORS: em produção defina CORS_ORIGINS com a URL pública do frontend (separados por vírgula).
// "*" funciona para desenvolvimento e para uma API pública somente leitura.
const allowedOrigins = (process.env.CORS_ORIGINS ?? '*')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);
const allowAllOrigins = allowedOrigins.length === 0 || allowedOrigins.includes('*');
app.use(
  cors({
    origin(origin, callback) {
      // requisições sem Origin (curl, health checks, server-to-server) são sempre permitidas
      if (!origin || allowAllOrigins || allowedOrigins.includes(origin.replace(/\/$/, ''))) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept', 'Authorization', 'X-Admin-Token'],
    maxAge: 86_400,
  }),
);

const asyncRoute = (handler: (req: Request, res: Response) => unknown | Promise<unknown>) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };
};

const intParam = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
};

const strParam = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

// ---------------------------------------------------------------------------
// SSE (antes do compression para não bufferizar os eventos)
// ---------------------------------------------------------------------------
app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('hello', { at: new Date().toISOString(), collector: getCollectorState() });
  const unsubscribe = subscribe((event, data) => {
    send(event, data);
  });
  const heartbeat = setInterval(() => {
    res.write(`: ping ${Date.now()}\n\n`);
  }, 25_000);
  heartbeat.unref?.();
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

app.use(compression());
app.use(express.json({ limit: '100kb' }));
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  const latest = getLatestSnapshot();
  res.json({
    ok: true,
    version: APP_VERSION,
    now: new Date().toISOString(),
    latestSnapshotId: latest?.id ?? null,
    latestCollectedAt: latest?.collectedAt ?? null,
    collector: getCollectorState(),
  });
});

app.get('/api/overview', asyncRoute((_req, res) => {
  res.json(getOverview());
}));

app.get('/api/series', asyncRoute((req, res) => {
  res.json(
    getSeries({
      range: strParam(req.query.range) ?? '24h',
      fromId: intParam(req.query.from),
      toId: intParam(req.query.to),
      maxPoints: intParam(req.query.maxPoints) ?? 400,
    }),
  );
}));

app.get('/api/regions', asyncRoute((req, res) => {
  const level = req.query.level === 'municipality' ? 'municipality' : 'neighborhood';
  res.json(
    getRegions(level, {
      snapshotId: intParam(req.query.snapshot),
      compareId: intParam(req.query.compareId),
      compareMode: req.query.compare === 'none' ? 'none' : req.query.compare === 'first' ? 'first' : 'previous',
    }),
  );
}));

app.get('/api/region-detail', asyncRoute((req, res) => {
  const level = req.query.level === 'municipality' ? 'municipality' : 'neighborhood';
  const key = strParam(req.query.key);
  if (!key) throw new ApiError(400, 'Informe a região (key).');
  res.json(
    getRegionDetail(level, key, {
      snapshotId: intParam(req.query.snapshot),
      compareId: intParam(req.query.compareId),
      compareMode: req.query.compare === 'none' ? 'none' : 'previous',
    }),
  );
}));

app.get('/api/occurrences', asyncRoute((req, res) => {
  const team = req.query.team === 'with' || req.query.team === 'without' ? req.query.team : 'any';
  res.json(
    getOccurrences({
      snapshotId: intParam(req.query.snapshot),
      q: strParam(req.query.q),
      municipality: strParam(req.query.municipality),
      neighborhood: strParam(req.query.neighborhood),
      situation: strParam(req.query.situation),
      type: strParam(req.query.type),
      team,
      minAffected: intParam(req.query.minAffected),
      sort: strParam(req.query.sort),
      order: req.query.order === 'asc' ? 'asc' : 'desc',
      page: intParam(req.query.page) ?? 1,
      pageSize: intParam(req.query.pageSize) ?? 25,
    }),
  );
}));

app.get('/api/occurrences/:number', asyncRoute((req, res) => {
  res.json(getOccurrenceDetail(String(req.params.number), intParam(req.query.snapshot)));
}));

app.get('/api/events', asyncRoute((req, res) => {
  res.json(
    getEvents({
      limit: intParam(req.query.limit) ?? 40,
      beforeId: intParam(req.query.before),
      category: strParam(req.query.category),
      severity: strParam(req.query.severity),
    }),
  );
}));

app.get('/api/diff', asyncRoute((req, res) => {
  res.json(getDiff(intParam(req.query.from), intParam(req.query.to)));
}));

app.get('/api/snapshots', asyncRoute((req, res) => {
  const limit = Math.min(1000, Math.max(1, intParam(req.query.limit) ?? 300));
  const items = getSnapshotOptions(limit);
  res.json({ items, total: Number((db.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number }).n) });
}));

app.get('/api/system', asyncRoute((_req, res) => {
  res.json(getSystemInfo());
}));

const settingsPayload = (req: Request) => ({
  intervalSeconds: getCollectorState().intervalSeconds,
  thresholds: getThresholds(),
  version: APP_VERSION,
  admin: { authorized: isAdmin(req), configured: Boolean(getAdminToken()) },
});

app.get('/api/settings', asyncRoute((req, res) => {
  res.json(settingsPayload(req));
}));

app.put('/api/settings', requireAdmin, asyncRoute((req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.intervalSeconds !== undefined) {
    const value = Number(body.intervalSeconds);
    if (!Number.isFinite(value) || value < 15 || value > 3600) {
      throw new ApiError(400, 'O intervalo de coleta deve ficar entre 15 e 3600 segundos.');
    }
    updateInterval(Math.round(value));
  }
  if (body.thresholds !== undefined) {
    const thresholds = validateThresholds(body.thresholds);
    if (!thresholds) throw new ApiError(400, 'Limites inválidos. Use valores crescentes: atenção ≤ elevado ≤ crítico ≤ extremo.');
    setSetting('impact_thresholds', thresholds);
  }
  res.json(settingsPayload(req));
}));

app.post('/api/collect', requireAdmin, asyncRoute(async (_req, res) => {
  const trigger = triggerManual();
  if (!trigger.started) {
    const message =
      trigger.reason === 'running'
        ? 'Já existe uma coleta em andamento. Tente novamente em alguns segundos.'
        : trigger.reason === 'cooldown'
          ? 'Aguarde alguns segundos entre coletas manuais.'
          : 'Coletor automático desativado neste processo (DISABLE_COLLECTOR=1).';
    res.status(trigger.reason === 'disabled' ? 503 : 409).json({ error: message, reason: trigger.reason, retryInMs: trigger.reason === 'cooldown' ? trigger.retryInMs : undefined });
    return;
  }
  const result = await trigger.result;
  if (!result) {
    res.status(502).json({ error: getCollectorState().lastError ?? 'Falha ao consultar a fonte da Light.' });
    return;
  }
  res.json({ ok: true, snapshotId: result.snapshot.id, events: result.events, durationMs: result.durationMs, first: result.first });
}));

// Compatibilidade para quem preferir chamar de /api/geo/coverage
app.get('/api/geo/coverage', asyncRoute((_req, res) => {
  res.json(getGeoStats());
}));

// Geometria normalizada dos bairros: fonte única para o mapa do frontend (separado).
app.get('/api/geo/neighborhoods.geojson', (_req, res) => {
  const geo = getGeoIndex();
  if (!geo.exists) {
    res.status(404).json({ error: 'Geometria não encontrada no servidor. Execute "npm run geo".' });
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(geo.path);
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Rota de API não encontrada.' });
});

app.get('/', (_req, res) => {
  res.json({
    name: 'Cobra Light API',
    version: APP_VERSION,
    description: 'API de monitoramento das ocorrências de energia da Light. O frontend é servido separadamente.',
    health: '/api/health',
    docs: 'README.md',
  });
});

// ---------------------------------------------------------------------------
// Erros
// ---------------------------------------------------------------------------
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return;
  if (error instanceof ApiError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof SyntaxError) {
    res.status(400).json({ error: 'JSON inválido no corpo da requisição.' });
    return;
  }
  console.error('[cobra-light] erro não tratado:', error);
  res.status(500).json({ error: 'Erro interno ao processar a requisição.' });
});

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
const server = app.listen(PORT, HOST, () => {
  console.log(`\n  ⚡ Cobra Light API · http://localhost:${PORT} (bind ${HOST})`);
  console.log(`     CORS: ${allowAllOrigins ? 'qualquer origem (*)' : allowedOrigins.join(', ')}`);
  if (process.env.DISABLE_COLLECTOR === '1') {
    console.log('     Coletor embutido DESATIVADO (DISABLE_COLLECTOR=1). Use "npm run collect".');
  } else {
    startScheduler();
    console.log(`     Coletor automático ativo · intervalo de ${getCollectorState().intervalSeconds}s`);
  }
  console.log('');
});

// Garante que valores padrão existam para a API de configurações.
if (!getSetting('impact_thresholds', null)) setSetting('impact_thresholds', DEFAULT_THRESHOLDS);

function shutdown() {
  console.log('\n[cobra-light] encerrando…');
  stopScheduler();
  server.close(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
