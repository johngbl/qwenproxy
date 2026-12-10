import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TEST_MOCK_QWEN_AUTH = "true";

import { config } from "../core/config.ts";
import {
  getFingerprintProfile,
  rotateFingerprintSeed,
  clearFingerprintCache,
} from "../services/fingerprint.ts";
import {
  recordWafHardBlock,
  noteWafRecovery,
  getWafHardBlockCount,
  setWafIdentityStore,
  hydrateFingerprintRotations,
  WAF_DEVICE_COOKIE_PATTERN,
} from "../core/waf-isolation.ts";
import {
  getAccountCooldownInfo,
  clearAccountCooldown,
} from "../core/account-manager.ts";

test("rotateFingerprintSeed changes the device identity deterministically", () => {
  clearFingerprintCache();
  const before = getFingerprintProfile("rot-acc");
  rotateFingerprintSeed("rot-acc");
  const after = getFingerprintProfile("rot-acc");

  assert.notEqual(after.seed, before.seed, "seed must change after rotation");
  // Deterministic again after the rotation (stable until the next one).
  assert.deepEqual(
    getFingerprintProfile("rot-acc"),
    after,
    "profile must be stable after rotation",
  );
  clearFingerprintCache();
});

test("hard WAF block rotates the fingerprint and quarantines the account", () => {
  clearFingerprintCache();
  const acc = "waf-hard-1";
  clearAccountCooldown(acc);
  const before = getFingerprintProfile(acc);

  const result = recordWafHardBlock(acc);

  assert.equal(result.fingerprintRotated, true);
  assert.notEqual(
    getFingerprintProfile(acc).seed,
    before.seed,
    "recovery must NOT return on the fingerprint the WAF already flagged",
  );
  const cd = getAccountCooldownInfo(acc);
  assert.ok(cd, "account must be quarantined after a hard block");
  assert.equal(cd!.reason, "WafChallenge");
  clearAccountCooldown(acc);
  clearFingerprintCache();
});

test("consecutive hard blocks escalate the quarantine, capped, and reset on recovery", () => {
  const acc = "waf-hard-2";
  clearAccountCooldown(acc);
  const base = config.captcha.accountCooldownMs;
  const cap = config.captcha.hardBlockMaxCooldownMs;

  const first = recordWafHardBlock(acc);
  assert.equal(first.cooldownMs, base);
  const second = recordWafHardBlock(acc);
  assert.equal(second.cooldownMs, Math.min(cap, base * 2));
  const third = recordWafHardBlock(acc);
  assert.equal(third.cooldownMs, Math.min(cap, base * 4));
  assert.equal(getWafHardBlockCount(acc), 3);

  noteWafRecovery(acc);
  assert.equal(getWafHardBlockCount(acc), 0);
  const afterRecovery = recordWafHardBlock(acc);
  assert.equal(
    afterRecovery.cooldownMs,
    base,
    "counter must reset after a successful stream",
  );

  clearAccountCooldown(acc);
});

test("escalation never exceeds the configured cap", () => {
  const acc = "waf-hard-3";
  clearAccountCooldown(acc);
  let last = 0;
  for (let i = 0; i < 10; i++) {
    last = recordWafHardBlock(acc).cooldownMs;
  }
  assert.ok(
    last <= config.captcha.hardBlockMaxCooldownMs,
    `cooldown ${last} must stay capped`,
  );
  clearAccountCooldown(acc);
});

test("a hard block invalidates the stale anti-bot headers and persists the salt", async () => {
  const acc = "waf-hard-store";
  clearAccountCooldown(acc);
  clearFingerprintCache();

  const invalidated: string[] = [];
  const saved: Array<{ accountId: string; salt: number }> = [];
  setWafIdentityStore({
    async invalidateAntiBotHeaders(id: string) {
      invalidated.push(id);
    },
    async saveFingerprintRotation(id: string, salt: number) {
      saved.push({ accountId: id, salt });
    },
    listFingerprintRotations() {
      return [];
    },
  });

  try {
    const result = recordWafHardBlock(acc);
    assert.equal(result.fingerprintRotated, true);
    // Fire-and-forget: let the microtask queue drain before asserting.
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(
      invalidated,
      [acc],
      "the pre-rotation bx-ua/bx-umidtoken pair must be dropped",
    );
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.accountId, acc);
    assert.ok(saved[0]!.salt > 0, "rotation salt must be persisted");
  } finally {
    setWafIdentityStore(null);
    clearAccountCooldown(acc);
    clearFingerprintCache();
  }
});

test("hydration restores a persisted rotation before the identity is reused", async () => {
  const acc = "waf-hydrate";
  clearFingerprintCache();
  const freshSeed = getFingerprintProfile(acc).seed;

  setWafIdentityStore({
    async invalidateAntiBotHeaders() {},
    async saveFingerprintRotation() {},
    async listFingerprintRotations() {
      return [{ accountId: acc, salt: 3 }];
    },
  });

  try {
    const restored = await hydrateFingerprintRotations();
    assert.equal(restored, 1);
    assert.notEqual(
      getFingerprintProfile(acc).seed,
      freshSeed,
      "a restart must not fall back to the flagged identity",
    );
  } finally {
    setWafIdentityStore(null);
    clearFingerprintCache();
  }
});

test("device cookie purge pattern matches WAF cookies but never auth cookies", () => {
  const deviceCookies = [
    "x5sec",
    "x5sec_v3",
    "x5sectag",
    "_____tmd_____",
    "bx-umidtoken",
    "bx_ua",
    "_uab_utm",
    "tfstk",
    "isg",
    "cna",
    "lsp",
    "ssxmod_itna",
    "ssxmod_itna2",
  ];
  for (const name of deviceCookies) {
    assert.equal(
      WAF_DEVICE_COOKIE_PATTERN.test(name),
      true,
      `${name} is a device/WAF cookie and must be purged on rotation`,
    );
  }

  const authCookies = [
    "token",
    "refresh_token",
    "qwen_session",
    "session_id",
    "acw_tc",
    "cdn_sec_tc",
  ];
  for (const name of authCookies) {
    assert.equal(
      WAF_DEVICE_COOKIE_PATTERN.test(name),
      false,
      `${name} belongs to the account session and must survive the purge`,
    );
  }
});
