import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearFingerprintCache,
  getFingerprintProfile,
  updateChromeMajor,
} from "../services/fingerprint.ts";
import { getStealthScript } from "../services/playwright.ts";

test("fingerprint profile is deterministic per account", () => {
  clearFingerprintCache();
  const first = getFingerprintProfile("account-a");
  const second = getFingerprintProfile("account-a");

  assert.deepEqual(second, first);
  assert.equal(first.accountId, "account-a");
  assert.match(first.userAgent, /Chrome\/\d+\.0\.\d+\.\d+/);
  assert.equal(first.platform, "Win32");
  assert.equal(first.locale, first.languages[0]);
  assert.equal(first.colorDepth, 24);
  assert.equal(first.pixelDepth, 24);
});

test("fingerprint profile varies across accounts without changing invariants", () => {
  clearFingerprintCache();
  const first = getFingerprintProfile("account-a");
  const second = getFingerprintProfile("account-b");

  assert.notEqual(second.seed, first.seed);
  assert.notEqual(second.accountId, first.accountId);
  assert.match(second.secChUa, /Google Chrome/);
  assert.equal(second.fullVersionList.length, second.brands.length);
  assert.ok(second.viewport.width >= 1280);
  assert.ok(second.viewport.height >= 720);
  assert.ok(second.hardwareConcurrency >= 4);
  assert.ok(second.deviceMemory >= 4);
});

test("stealth script exempts punish/challenge contexts and seeds canvas/WebGL noise deterministically", () => {
  clearFingerprintCache();
  const profile = getFingerprintProfile("punish-exempt-account");
  const script = getStealthScript(profile);

  // Must parse cleanly as valid JavaScript
  new Function(script);

  assert.match(script, /function isPunishChallengeContext\(\)/);
  assert.match(script, /_____tmd_____/);
  assert.match(script, /#nocaptcha/);
  assert.match(script, /puzzle-captcha/);
  assert.match(script, /scratch-captcha/);
  assert.match(script, /applyWebglReadPixelsNoise\(this, width, height, pixels\)/);
  assert.match(script, /noisyCanvases\.has\(canvas\)/);
  assert.doesNotMatch(script, /\bcanvasRng\(\)/);
  assert.doesNotMatch(script, /\bwebglRng\(\)/);
});
