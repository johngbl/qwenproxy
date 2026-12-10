import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  saveAuthSession,
  getValidAuthSession,
  getStoredAuthSession,
  deleteAuthSession,
  clearAuthSessionAntiBotHeaders,
  listFingerprintRotations,
  saveFingerprintRotation,
  getDatabase,
  closeDatabase,
} from "../core/database.ts";

test("auth-session-persistence: saves and retrieves a valid auth session", () => {
  const db = getDatabase();
  const accountId = "test-acc-valid-1";

  deleteAuthSession(accountId);

  const now = Date.now();
  saveAuthSession(accountId, {
    cookie: "token=valid.jwt.token; other=123",
    userAgent: "Mozilla/5.0 TestChrome",
    bxV: "2.5.37",
    bxUa: "test-bx-ua-token",
    bxUmidtoken: "test-bx-umidtoken",
    secChUa: '"Chromium";v="153"',
    secChUaMobile: "?0",
    secChUaPlatform: '"Windows"',
    version: "0.2.91",
    userId: "u-12345",
    tokenExpiresAt: Math.floor(now / 1000) + 36000,
    capturedAt: now,
  });

  const session = getValidAuthSession(accountId, 4 * 60 * 60 * 1000);
  assert.ok(session !== null, "expected session to be found and valid");
  assert.equal(session?.accountId, accountId);
  assert.equal(session?.bxUa, "test-bx-ua-token");
  assert.equal(session?.bxUmidtoken, "test-bx-umidtoken");
  assert.equal(session?.bxV, "2.5.37");
  assert.equal(session?.version, "0.2.91");

  deleteAuthSession(accountId);
});

test("auth-session-persistence: rejects expired capturedAt headers", () => {
  const accountId = "test-acc-expired-capture";
  deleteAuthSession(accountId);

  const fiveHoursAgo = Date.now() - 5 * 60 * 60 * 1000;
  saveAuthSession(accountId, {
    cookie: "token=valid.jwt.token",
    userAgent: "Mozilla/5.0 TestChrome",
    bxV: "2.5.37",
    bxUa: "test-bx-ua",
    bxUmidtoken: "test-bx-umidtoken",
    capturedAt: fiveHoursAgo,
  });

  // Requesting with 4h TTL should return null
  const session = getValidAuthSession(accountId, 4 * 60 * 60 * 1000);
  assert.equal(session, null, "expected expired capturedAt session to return null");

  deleteAuthSession(accountId);
});

test("auth-session-persistence: rejects session with expired token", () => {
  const accountId = "test-acc-expired-token";
  deleteAuthSession(accountId);

  const now = Date.now();
  saveAuthSession(accountId, {
    cookie: "token=expired.jwt.token",
    userAgent: "Mozilla/5.0 TestChrome",
    bxV: "2.5.37",
    bxUa: "test-bx-ua",
    bxUmidtoken: "test-bx-umidtoken",
    tokenExpiresAt: Math.floor(now / 1000) - 100, // expired 100s ago
    capturedAt: now,
  });

  const session = getValidAuthSession(accountId, 4 * 60 * 60 * 1000);
  assert.equal(session, null, "expected expired token session to return null");

  deleteAuthSession(accountId);
});

test("auth-session-persistence: clearing anti-bot headers keeps the auth cookie", () => {
  const accountId = "test-acc-antibot-clear";
  deleteAuthSession(accountId);

  const now = Date.now();
  saveAuthSession(accountId, {
    cookie: "token=valid.jwt.token",
    userAgent: "Mozilla/5.0 TestChrome",
    bxV: "2.5.37",
    bxUa: "stale-bx-ua",
    bxUmidtoken: "stale-umidtoken",
    refreshToken: "refresh-123",
    capturedAt: now,
  });
  assert.ok(getValidAuthSession(accountId), "session must start valid");

  clearAuthSessionAntiBotHeaders(accountId);

  assert.equal(
    getValidAuthSession(accountId),
    null,
    "stale anti-bot headers must not be restorable after rotation",
  );
  const stored = getStoredAuthSession(accountId);
  assert.equal(stored?.cookie, "token=valid.jwt.token");
  assert.equal(stored?.refreshToken, "refresh-123", "refresh token must survive so capture stays authenticated");
  assert.equal(stored?.bxUa, "");

  deleteAuthSession(accountId);
});

test("auth-session-persistence: fingerprint rotations round-trip and ignore zero", () => {
  const accountId = "test-acc-rotation";
  saveFingerprintRotation(accountId, 0);
  assert.equal(
    listFingerprintRotations().some((row) => row.accountId === accountId),
    false,
    "salt 0 is the default identity and must not be persisted",
  );

  saveFingerprintRotation(accountId, 2);
  saveFingerprintRotation(accountId, 4);
  const row = listFingerprintRotations().find((r) => r.accountId === accountId);
  assert.equal(row?.salt, 4, "the latest salt must win");

  getDatabase().prepare("DELETE FROM fingerprint_rotations WHERE account_id = ?").run(accountId);
});
