/**
 * WAF hard-block contingency (aligned with upstream account-isolation.ts).
 *
 * When a Baxia/TMD challenge could NOT be solved, quarantining the account is
 * not enough: the fingerprint seed is derived from the accountId, so the
 * account returns from cooldown on the SAME device identity the WAF already
 * flagged, and the challenge re-propagates immediately. The contingency here:
 *  - escalates the quarantine window per consecutive hard block (×2, capped),
 *  - rotates the account's fingerprint seed (fresh device identity),
 *  - closes the account's Playwright context after purging the anti-bot cookies
 *    the WAF issued to the previous identity, so the next use re-initializes as
 *    a genuinely new device (auth cookies are preserved).
 *
 * Strictly per-account: a block on one account never touches another's state.
 */
import { config } from "./config.ts";
import { logger } from "./logger.ts";
import { markAccountRateLimited } from "./account-manager.ts";
import {
  getFingerprintRotation,
  rotateFingerprintSeed,
  setFingerprintRotation,
} from "../services/fingerprint.ts";

const ESCALATION_FACTOR = 2;
const MAX_CONSECUTIVE_FOR_ESCALATION = 4;

interface WafBlockState {
  consecutiveHardBlocks: number;
  lastBlockAt: number;
}

const states = new Map<string, WafBlockState>();

export interface WafBlockResult {
  cooldownMs: number;
  fingerprintRotated: true;
  escalated: boolean;
}

type ContextResetListener = (accountId: string) => void | Promise<void>;
let contextResetListener: ContextResetListener | null = null;

/**
 * Cookie names the WAF issues to a *device* identity (punish pass, uab/device
 * tracking), as opposed to cookies that belong to the logged-in *account*.
 * When the fingerprint seed rotates, the browser profile still carries the old
 * device's cookies, so the rotated context presents as the flagged device and
 * the challenge re-fires immediately. Auth cookies (`token`, `refresh_token`,
 * session ids) deliberately do not match: the recapture must stay authenticated.
 */
export const WAF_DEVICE_COOKIE_PATTERN =
  /^(x5sec|x5sectag|_____tmd_____|bx[-_]|_uab_|tfstk|isg$|cna$|lsp$|ssxmod_itna)/i;

/**
 * Persistence half of the contingency. A rotation is worthless if the process
 * then restores the anti-bot headers minted under the old identity, or loses
 * the salt on restart. Wired by the Playwright layer so this module stays
 * unit-testable without a database.
 */
export interface WafIdentityStore {
  invalidateAntiBotHeaders(accountId: string): void | Promise<void>;
  saveFingerprintRotation(accountId: string, salt: number): void | Promise<void>;
  listFingerprintRotations():
    | Array<{ accountId: string; salt: number }>
    | Promise<Array<{ accountId: string; salt: number }>>;
}

let identityStore: WafIdentityStore | null = null;

export function setWafIdentityStore(store: WafIdentityStore | null): void {
  identityStore = store;
}

/**
 * Re-apply every persisted rotation. Call once during bootstrap, before any
 * account context is created, or the first init uses the flagged identity.
 */
export async function hydrateFingerprintRotations(): Promise<number> {
  if (!identityStore) return 0;
  let restored = 0;
  const rows = await identityStore.listFingerprintRotations();
  for (const { accountId, salt } of rows) {
    if (!accountId || !Number.isFinite(salt) || salt <= 0) continue;
    setFingerprintRotation(accountId, salt);
    restored++;
  }
  return restored;
}

/**
 * Register the hook that physically resets an account's browser context after
 * a fingerprint rotation. Injected by the Playwright layer so this module
 * stays decoupled from it (and unit-testable without a browser).
 */
export function setWafContextResetListener(fn: ContextResetListener | null): void {
  contextResetListener = fn;
}

function getState(accountId: string): WafBlockState {
  let state = states.get(accountId);
  if (!state) {
    state = { consecutiveHardBlocks: 0, lastBlockAt: 0 };
    states.set(accountId, state);
  }
  return state;
}

export function getWafHardBlockCount(accountId: string): number {
  return states.get(accountId)?.consecutiveHardBlocks ?? 0;
}

/**
 * Record an unsolvable WAF challenge on `accountId`: quarantine (escalating),
 * rotate the device fingerprint, and reset the browser context.
 */
export function recordWafHardBlock(accountId: string): WafBlockResult {
  const state = getState(accountId);
  state.consecutiveHardBlocks += 1;
  state.lastBlockAt = Date.now();

  const base = config.captcha.accountCooldownMs;
  const cap = config.captcha.hardBlockMaxCooldownMs;
  const exponent = Math.min(
    state.consecutiveHardBlocks - 1,
    MAX_CONSECUTIVE_FOR_ESCALATION,
  );
  const cooldownMs = Math.min(cap, base * Math.pow(ESCALATION_FACTOR, exponent));

  if (cooldownMs > 0) {
    markAccountRateLimited(accountId, cooldownMs, "WafChallenge");
  }

  rotateFingerprintSeed(accountId);
  const salt = getFingerprintRotation(accountId);
  logger.warn(
    `[WafIsolation] Hard WAF block on ${accountId}: fingerprint rotated (streak ${state.consecutiveHardBlocks}), quarantined ${Math.round(cooldownMs / 1000)}s`,
  );

  if (identityStore) {
    // A stale bx-ua from the pre-rotation context is worse than no header at
    // all: the WAF sees a device mismatch and blocks instantly. Drop the cached
    // anti-bot pair and let the next init capture a fresh one.
    void Promise.resolve(identityStore.invalidateAntiBotHeaders(accountId)).catch(
      (error: unknown) => {
        logger.warn(
          `[WafIsolation] Anti-bot header invalidation failed for ${accountId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
    );
    void Promise.resolve(identityStore.saveFingerprintRotation(accountId, salt)).catch(
      (error: unknown) => {
        logger.warn(
          `[WafIsolation] Fingerprint salt persist failed for ${accountId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
    );
  }

  if (contextResetListener) {
    // Best-effort: the next use re-initializes the context with the rotated
    // profile; a failed close must not abort the quarantine.
    void Promise.resolve(contextResetListener(accountId)).catch((error: unknown) => {
      logger.warn(
        `[WafIsolation] Context reset listener failed for ${accountId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  return {
    cooldownMs,
    fingerprintRotated: true,
    escalated: state.consecutiveHardBlocks > 1,
  };
}

/** A successful stream on the account clears the escalation streak. */
export function noteWafRecovery(accountId: string): void {
  const state = states.get(accountId);
  if (state && state.consecutiveHardBlocks > 0) {
    state.consecutiveHardBlocks = 0;
  }
}

/** Test/admin helper: drop all isolation state for an account. */
export function clearWafIsolation(accountId: string): void {
  states.delete(accountId);
}
