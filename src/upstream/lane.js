import { codeHeaders } from './identity.js';

/**
 * DeepAI raises and narrows its accepted lane revision over time (observed:
 * 7 accepted 2026-11-25, only 8 accepted by 2026-12-02). A hardcoded lane
 * bricks every key with 426 lane_version_unsupported until somebody edits a
 * config file, so the gateway discovers the current lane itself, persists it
 * in SQLite, and retries once after adoption.
 *
 * An explicit DEEPAI_LANE_VERSION pins the lane and disables auto-management.
 */

const SUPPORTED_LANES = ['8', '9', '10', '7', '11'];

let current = null;
let envLocked = false;
let persist = null;
let detecting = null;

export function initLane({ fallback, locked, saver }) {
  envLocked = locked === true;
  persist = typeof saver === 'function' ? saver : null;
  current = null;
  return fallback;
}

export function currentLane(fallback) {
  return current ?? fallback;
}

export function laneIsManaged() {
  return !envLocked;
}

/**
 * Sweeps the plausible revisions with any usable account key and adopts the
 * first revision DeepAI answers beyond 426. Single-flight.
 */
export function detectLane({ fetchImpl, origin, apiKey, baseFallback, logger, signal }) {
  if (envLocked) return Promise.resolve(currentLane(baseFallback));
  if (detecting !== null) return detecting;
  detecting = (async () => {
    for (const lane of SUPPORTED_LANES) {
      try {
        const response = await fetchImpl(`${origin}/deepai_code/theos`, {
          headers: codeHeaders(lane, { 'Api-Key': apiKey, accept: 'application/json' }),
          redirect: 'error',
          signal: signal ?? AbortSignal.timeout(8_000),
        });
        if (response.status === 426) continue;
        current = lane;
        try { persist?.(lane); } catch {}
        logger?.info(`upstream lane adopted: ${lane}`);
        return lane;
      } catch {
        continue;
      }
    }
    return currentLane(baseFallback);
  })().finally(() => {
    detecting = null;
  });
  return detecting;
}

/** Restores the persisted lane at boot. */
export function restoreLane(saved) {
  if (envLocked || typeof saved !== 'string') return;
  if (/^\d{1,3}$/.test(saved)) current = saved;
}
