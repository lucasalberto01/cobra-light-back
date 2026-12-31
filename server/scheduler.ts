import { db, getSetting, setSetting } from './db';
import { collectOnce, getIntervalSeconds, type CollectResult } from './collector';
import { publish } from './bus';
import type { CollectorState } from '../shared/types';

interface MutableCollectorState extends CollectorState {
  booted: boolean;
}

const state: MutableCollectorState = {
  enabled: false,
  running: false,
  online: false,
  intervalSeconds: getIntervalSeconds(),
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

function hydrate(): void {
  const last = db.prepare('SELECT * FROM collection_runs WHERE status != ? ORDER BY id DESC LIMIT 1').get('running') as Record<string, any> | undefined;
  if (!last) return;
  state.lastStartedAt = last.started_at ?? null;
  state.lastFinishedAt = last.finished_at ?? null;
  state.lastStatus = last.status === 'success' ? 'success' : 'error';
  state.lastError = last.error ?? null;
  state.totalRuns = Number((db.prepare('SELECT COUNT(*) AS n FROM collection_runs WHERE status != ?').get('running') as { n: number }).n);
  state.errorRuns = Number((db.prepare("SELECT COUNT(*) AS n FROM collection_runs WHERE status = 'error'").get() as { n: number }).n);
  const avg = db.prepare("SELECT AVG(duration_ms) AS v FROM collection_runs WHERE status = 'success'").get() as { v: number | null };
  state.avgDurationMs = Math.round(Number(avg.v ?? 0));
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
    .then((result) => {
      state.lastStatus = 'success';
      state.lastError = null;
      state.totalRuns += 1;
      state.avgDurationMs = Math.round((state.avgDurationMs * Math.max(0, state.totalRuns - 1) + result.durationMs) / state.totalRuns);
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

export function startScheduler(): void {
  if (state.enabled) return;
  state.enabled = true;
  state.intervalSeconds = getIntervalSeconds();
  state.lastStatus = 'never';
  state.totalRuns = 0;
  state.errorRuns = 0;
  hydrate();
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

export function updateInterval(seconds: number): void {
  state.intervalSeconds = seconds;
  setSetting('collect_interval_seconds', seconds);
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

export function getStoredInterval(): number {
  return getSetting('collect_interval_seconds', getIntervalSeconds());
}
