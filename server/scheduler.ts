import { dbGet, getSetting, setSetting } from './db';
import { collectOnce, getIntervalSeconds, type CollectResult } from './collector';
import { publish } from './bus';
import { invalidateCache } from './cache';
import type { CollectorState } from '../shared/types';

interface MutableCollectorState extends CollectorState {
  booted: boolean;
}

const state: MutableCollectorState = {
  enabled: false,
  running: false,
  online: false,
  intervalSeconds: Math.max(15, Number(process.env.COLLECT_INTERVAL_SECONDS ?? 60)),
  lastStartedAt: null,
  lastFinishedAt: null,
  nextRunAt: null,
  lastStatus: 'never',
  lastError: null,
  totalRuns: 0,
  errorRuns: 0,
  avgDurationMs: 0,
  booted: false,
};

let timer: NodeJS.Timeout | null = null;
let active: Promise<CollectResult | null> | null = null;
let lastTriggerAt = 0;
const MANUAL_COOLDOWN_MS = 8000;

async function hydrate(): Promise<void> {
  const last = await dbGet<Record<string, any>>("SELECT * FROM collection_runs WHERE status != ? ORDER BY id DESC LIMIT 1", ['running']);
  if (!last) return;
  state.lastStartedAt = last.started_at ?? null;
  state.lastFinishedAt = last.finished_at ?? null;
  state.lastStatus = last.status === 'success' ? 'success' : 'error';
  state.lastError = last.error ?? null;
  const totals = await dbGet<{ total: string | number; errors: string | number; avg: string | number | null }>(
    "SELECT COUNT(*) FILTER (WHERE status != 'running') AS total, COUNT(*) FILTER (WHERE status = 'error') AS errors, AVG(duration_ms) FILTER (WHERE status = 'success') AS avg FROM collection_runs",
  ).catch(async () => {
    // Fallback portátil (SQLite não suporta FILTER em versões antigas).
    const total = await dbGet<{ n: string | number }>("SELECT COUNT(*) AS n FROM collection_runs WHERE status != 'running'");
    const errors = await dbGet<{ n: string | number }>("SELECT COUNT(*) AS n FROM collection_runs WHERE status = 'error'");
    const avg = await dbGet<{ v: string | number | null }>("SELECT AVG(duration_ms) AS v FROM collection_runs WHERE status = 'success'");
    return { total: total?.n ?? 0, errors: errors?.n ?? 0, avg: avg?.v ?? 0 };
  });
  state.totalRuns = Number(totals?.total ?? 0);
  state.errorRuns = Number(totals?.errors ?? 0);
  state.avgDurationMs = Math.round(Number(totals?.avg ?? 0));
  state.booted = true;
}

function refreshOnline(): void {
  const finished = state.lastFinishedAt ? Date.parse(state.lastFinishedAt) : 0;
  const fresh = finished > 0 && Date.now() - finished < Math.max(state.intervalSeconds * 3, 180) * 1000;
  state.online = state.enabled && state.lastStatus === 'success' && fresh;
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

function scheduleNext(): void {
  clearTimer();
  if (!state.enabled) return;
  state.nextRunAt = new Date(Date.now() + state.intervalSeconds * 1000).toISOString();
  timer = setTimeout(() => {
    void runNow('auto');
  }, state.intervalSeconds * 1000);
  timer.unref?.();
}

async function runNow(trigger: 'auto' | 'manual' | 'startup'): Promise<CollectResult | null> {
  if (active) return active;
  clearTimer();
  state.running = true;
  state.lastStartedAt = new Date().toISOString();
  state.nextRunAt = null;
  state.lastError = null;

  active = collectOnce(trigger)
    .then(async (result) => {
      state.lastStatus = 'success';
      state.lastError = null;
      state.totalRuns += 1;
      state.avgDurationMs = Math.round((state.avgDurationMs * Math.max(0, state.totalRuns - 1) + result.durationMs) / state.totalRuns);
      await invalidateCache();
      publish('snapshot', { id: result.snapshot.id, collectedAt: result.snapshot.collectedAt, events: result.events, first: result.first });
      return result;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      state.lastStatus = 'error';
      state.lastError = message;
      state.errorRuns += 1;
      publish('collection_error', { message, at: new Date().toISOString() });
      return null;
    })
    .finally(() => {
      state.running = false;
      state.lastFinishedAt = new Date().toISOString();
      state.booted = true;
      refreshOnline();
      active = null;
      scheduleNext();
    });

  return active;
}

export async function startScheduler(): Promise<void> {
  if (state.enabled) return;
  state.enabled = true;
  state.intervalSeconds = await getIntervalSeconds();
  state.lastStatus = 'never';
  state.totalRuns = 0;
  state.errorRuns = 0;
  await hydrate();
  void runNow('startup');
}

export function stopScheduler(): void {
  state.enabled = false;
  clearTimer();
  state.nextRunAt = null;
  refreshOnline();
}

export type ManualTriggerResult =
  | { started: true; result: Promise<CollectResult | null> }
  | { started: false; reason: 'disabled' | 'running' | 'cooldown'; retryInMs?: number };

export function triggerManual(): ManualTriggerResult {
  if (!state.enabled) return { started: false, reason: 'disabled' };
  if (active || state.running) return { started: false, reason: 'running' };
  const elapsed = Date.now() - lastTriggerAt;
  if (elapsed < MANUAL_COOLDOWN_MS) return { started: false, reason: 'cooldown', retryInMs: MANUAL_COOLDOWN_MS - elapsed };
  lastTriggerAt = Date.now();
  return { started: true, result: runNow('manual') };
}

export async function updateInterval(seconds: number): Promise<void> {
  state.intervalSeconds = seconds;
  await setSetting('collect_interval_seconds', seconds);
  if (state.enabled && !active) scheduleNext();
}

export function getCollectorState(): CollectorState {
  refreshOnline();
  return {
    enabled: state.enabled,
    running: state.running,
    online: state.online,
    intervalSeconds: state.intervalSeconds,
    lastStartedAt: state.lastStartedAt,
    lastFinishedAt: state.lastFinishedAt,
    nextRunAt: state.nextRunAt,
    lastStatus: state.lastStatus,
    lastError: state.lastError,
    totalRuns: state.totalRuns,
    errorRuns: state.errorRuns,
    avgDurationMs: state.avgDurationMs,
  };
}
