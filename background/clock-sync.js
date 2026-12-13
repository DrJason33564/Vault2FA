// SPDX-License-Identifier: MIT
'use strict';

const CLOCK_SYNC_SETTINGS_KEY = 'clockSyncSettings';
const CLOCK_SYNC_STATE_KEY = 'clockSyncState';
const CLOCK_SYNC_ALARM = 'clockSync';
const CLOCK_SYNC_SOURCES = Object.freeze({
  google: 'https://www.google.com/generate_204',
  cloudflare: 'https://cp.cloudflare.com/',
});
const CLOCK_SYNC_MAX_SOURCES = 3;
const CLOCK_SYNC_TIMEOUT_MS = 5000;
const CLOCK_SYNC_MAX_RTT_MS = 2000;
const DEFAULT_CLOCK_SYNC_SETTINGS = {
  enabled: false,
  sources: ['google'],
  maxOffsetSeconds: 300,
  intervalMinutes: 1440,
};
const DEFAULT_CLOCK_SYNC_STATE = {
  offsetMs: null,
  lastSyncAt: null,
  lastSyncResult: null,
};

let clockSyncTail = Promise.resolve();
let clockSyncRun = null;

function queueClockSyncOperation(operation){
  const result = clockSyncTail.then(operation);
  clockSyncTail = result.catch(() => {});
  return result;
}

function normalizeClockSyncSettings(input = {}){
  const sources = Array.isArray(input.sources)
    ? [...new Set(input.sources.filter(id => typeof id === 'string' && Object.hasOwn(CLOCK_SYNC_SOURCES, id)))].slice(0, CLOCK_SYNC_MAX_SOURCES)
    : [];
  return {
    enabled: input.enabled === true,
    sources: sources.length ? sources : DEFAULT_CLOCK_SYNC_SETTINGS.sources,
    maxOffsetSeconds: Number.isInteger(input.maxOffsetSeconds) && input.maxOffsetSeconds > 0
      && Number.isSafeInteger(input.maxOffsetSeconds * 1000) ? input.maxOffsetSeconds : DEFAULT_CLOCK_SYNC_SETTINGS.maxOffsetSeconds,
    intervalMinutes: Number.isInteger(input.intervalMinutes) && input.intervalMinutes > 0
      && Number.isSafeInteger(input.intervalMinutes * 60000) ? input.intervalMinutes : DEFAULT_CLOCK_SYNC_SETTINGS.intervalMinutes,
  };
}

async function getClockSyncInfo(){
  const stored = await browser.storage.local.get([CLOCK_SYNC_SETTINGS_KEY, CLOCK_SYNC_STATE_KEY]);
  return {
    settings: normalizeClockSyncSettings(stored[CLOCK_SYNC_SETTINGS_KEY] || {}),
    state: Object.assign({}, DEFAULT_CLOCK_SYNC_STATE, stored[CLOCK_SYNC_STATE_KEY]),
  };
}

async function getClockSyncTimestamp(){
  const stored = await browser.storage.local.get(CLOCK_SYNC_STATE_KEY).catch(() => ({}));
  const offsetMs = stored[CLOCK_SYNC_STATE_KEY]?.offsetMs;
  return Date.now() + (Number.isFinite(offsetMs) ? offsetMs : 0);
}

function nextClockSyncAt(settings, state, now){
  // A wall clock jump backwards must not postpone the next attempt indefinitely.
  if(!Number.isFinite(state.lastSyncAt) || state.lastSyncAt > now) return now;
  return state.lastSyncAt + settings.intervalMinutes * 60000;
}

async function scheduleClockSyncAlarm(settings, state){
  if(!settings.enabled){
    await browser.alarms.clear(CLOCK_SYNC_ALARM);
    return;
  }
  const now = Date.now();
  const when = nextClockSyncAt(settings, state, now);
  await browser.alarms.create(CLOCK_SYNC_ALARM, { when });
}

async function writeClockSyncSettings(input){
  const settings = normalizeClockSyncSettings(input);
  await browser.storage.local.set({ [CLOCK_SYNC_SETTINGS_KEY]: settings });
  return settings;
}

function saveClockSyncSettings(input){
  return queueClockSyncOperation(async () => {
    const { state } = await getClockSyncInfo();
    const settings = await writeClockSyncSettings(input);
    await scheduleClockSyncAlarm(settings, state);
    return { settings, state };
  });
}

function clearClockSyncOffset(){
  return queueClockSyncOperation(async () => {
    const { state } = await getClockSyncInfo();
    state.offsetMs = null;
    await browser.storage.local.set({ [CLOCK_SYNC_STATE_KEY]: state });
    await appendDebugInfoSafely('Clock sync offset cleared');
    return state;
  });
}

async function sampleClockSyncSource(source, maxOffsetMs){
  const controller = new AbortController();
  const startWallMs = Date.now();
  const startMonotonicMs = performance.now();
  const timeout = setTimeout(() => controller.abort(), CLOCK_SYNC_TIMEOUT_MS);
  try {
    const response = await fetch(CLOCK_SYNC_SOURCES[source], {
      method: 'HEAD',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    });
    const rttMs = performance.now() - startMonotonicMs;
    const sample = { source, status: response.status, rttMs: Math.round(rttMs) };
    if(!response.ok) return { ...sample, reason: 'http_error' };
    const serverTimeMs = Date.parse(response.headers.get('Date'));
    if(!Number.isFinite(serverTimeMs)) return { ...sample, reason: 'invalid_date' };
    if(rttMs > CLOCK_SYNC_MAX_RTT_MS) return { ...sample, reason: 'high_latency' };
    if(Math.abs(Date.now() - startWallMs - rttMs) > 1000) return { ...sample, reason: 'clock_changed' };
    const offsetMs = serverTimeMs - (startWallMs + rttMs / 2);
    if(Math.abs(offsetMs) > maxOffsetMs) return { ...sample, offsetMs: Math.round(offsetMs), reason: 'offset_limit' };
    return { ...sample, offsetMs, reason: 'accepted' };
  } catch (_) {
    return {
      source,
      rttMs: Math.round(performance.now() - startMonotonicMs),
      reason: controller.signal.aborted ? 'timeout' : 'network_error',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function performClockSync(settings, previousState, trigger){
  const samples = await Promise.all(settings.sources.map(async source => {
    const sample = await sampleClockSyncSource(source, settings.maxOffsetSeconds * 1000);
    const { offsetMs, ...details } = sample;
    await appendDebugInfoSafely('Clock sync source completed', {
      trigger,
      ...details,
      offsetMs: Number.isFinite(offsetMs) ? Math.round(offsetMs) : null,
    });
    return sample;
  }));
  const offsets = samples.filter(sample => sample.reason === 'accepted').map(sample => sample.offsetMs);
  const state = {
    offsetMs: offsets.length ? Math.round((Math.min(...offsets) + Math.max(...offsets)) / 2) : previousState.offsetMs,
    lastSyncAt: Date.now(),
    lastSyncResult: offsets.length ? 'success' : 'failed',
  };
  await browser.storage.local.set({ [CLOCK_SYNC_STATE_KEY]: state });
  await appendDebugInfoSafely('Clock sync completed', {
    trigger,
    ...state,
    acceptedSources: offsets.length,
    selectedSources: settings.sources.length,
    maxOffsetSeconds: settings.maxOffsetSeconds,
  });
  return state;
}

function runClockSync(trigger){
  if(clockSyncRun){
    if(trigger === 'manual') clockSyncRun.trigger = trigger;
    return clockSyncRun.promise;
  }

  const run = { trigger };
  clockSyncRun = run;
  run.promise = queueClockSyncOperation(async () => {
    const { settings, state: previousState } = await getClockSyncInfo();
    const now = Date.now();
    const due = settings.enabled && nextClockSyncAt(settings, previousState, now) <= now;
    if(run.trigger !== 'manual' && !due){
      // A manual request arriving while the alarm is rearmed must start its own attempt.
      clockSyncRun = null;
      await scheduleClockSyncAlarm(settings, previousState);
      return { settings, state: previousState };
    }
    let state = previousState;
    try {
      state = await performClockSync(settings, previousState, run.trigger);
      return { settings, state };
    } finally {
      await scheduleClockSyncAlarm(settings, state);
    }
  }).finally(() => {
    if(clockSyncRun === run) clockSyncRun = null;
  });
  return run.promise;
}

function checkClockSync(trigger){
  runClockSync(trigger).catch(err => appendDebugInfoSafely('Clock sync task failed', {
    trigger,
    ...getDebugErrorInfo(err),
  }));
}
