import test from "node:test";
import assert from "node:assert";

// Env BEFORE module load so error-classifier/qwen use mock/stable config.
process.env.TEST_MOCK_QWEN_AUTH = "true";

import { classifyError } from "../api/error-classifier.ts";
import {
  ClientAbortedError,
  UpstreamRateLimit,
  InternalError,
  ServiceUnavailable,
  UpstreamAccessDeniedError,
} from "../core/errors.ts";
import { sendOpenAIError } from "../api/error-helpers.ts";
import {
  WafChallengeError,
  QwenUpstreamError,
  RetryableQwenStreamError,
  statusFromOpenAIError,
} from "../services/qwen-errors.ts";
import { parseQwenErrorPayload } from "../routes/chat/errors.ts";
import {
  computeDynamicIdleTimeout,
  isBrowserUnauthorizedPayload,
} from "../services/qwen.ts";
import { config } from "../core/config.ts";

/**
 * Uses the LIVE-logs audit (2026-08-21):
 *  - client aborts were logged as ❌ unknown (should be silent);
 *  - "All configured accounts are on cooldown" surfaced as a 500 InternalError
 *    even though acquireUpstreamStream set upstreamStatus=429 (classifyError
 *    ignored the hint);
 *  - a parallel-escape stream of a THINKING model was killed by the 15s idle
 *    cap after a legitimate >15s reasoning gap (etimedout 15000ms on a
 *    564KB full-replay in the log).
 */

// --- Bug A: a client abort must classify as ClientAbortedError (silent 499),
// never as a retryable/upstream failure.
test("A: 'client aborted' message classifies as ClientAbortedError (silent)", () => {
  const err = new Error("client aborted before stream creation");
  const classified = classifyError(err);
  assert.ok(
    classified instanceof ClientAbortedError,
    `expected ClientAbortedError, got ${classified.constructor.name} (${classified.statusCode})`,
  );
});

test("A: typed ClientAbortedError stays ClientAbortedError", () => {
  const classified = classifyError(new ClientAbortedError("client aborted"));
  assert.ok(classified instanceof ClientAbortedError);
});

// --- Bug B: an error carrying upstreamStatus=429 must classify as
// UpstreamRateLimit (429), not fall through to InternalError (500).
test("B: error with upstreamStatus=429 classifies as UpstreamRateLimit, not 500", () => {
  const cooldownError: any = new Error(
    "All configured accounts are on cooldown. Retry in about 9800s.",
  );
  cooldownError.upstreamStatus = 429;
  const classified = classifyError(cooldownError);
  assert.ok(
    classified instanceof UpstreamRateLimit,
    `expected UpstreamRateLimit, got ${classified.constructor.name} (${classified.statusCode})`,
  );
  assert.strictEqual(classified.statusCode, 429);
  assert.ok(
    !(classified instanceof InternalError),
    "must NOT be InternalError (500)",
  );
});

test("B: typed UpstreamRateLimit stays 429", () => {
  const classified = classifyError(
    new UpstreamRateLimit("All accounts on cooldown"),
  );
  assert.ok(classified instanceof UpstreamRateLimit);
  assert.strictEqual(classified.statusCode, 429);
});

// --- Bug C: the parallel-escape idle cap must not kill THINKING streams.
// Thinking models legitimately pause >15s between reasoning chunks; only
// non-thinking auxiliary streams get the tight cap.
test("C: thinking + parallel-escape does NOT get the 15s idle cap (uses reasoning base)", () => {
  const ms = computeDynamicIdleTimeout({
    enableThinking: true,
    parallelEscape: true,
    baseTimeoutMs: 180_000,
    payloadSize: 564_179, // the full-replay from the log
  });
  // 180s base + 30s/MB (0.54MB → ceil(30s*0.54)=17s) = ~197s. NEVER 15s.
  assert.ok(
    ms >= 180_000,
    `thinking parallel-escape must keep the reasoning idle window, got ${ms}ms`,
  );
});

test("C: non-thinking parallel-escape still gets the tight 15s cap", () => {
  const ms = computeDynamicIdleTimeout({
    enableThinking: false,
    parallelEscape: true,
    baseTimeoutMs: 60_000,
    payloadSize: 500,
  });
  assert.ok(ms <= 15_000, `auxiliary non-thinking idle must stay short, got ${ms}ms`);
});

test("C: large non-thinking parallel-escape (e.g. Zed context compaction) does NOT get the tight 15s cap", () => {
  const ms = computeDynamicIdleTimeout({
    enableThinking: false,
    parallelEscape: true,
    baseTimeoutMs: 60_000,
    payloadSize: 100_000, // 100KB context compaction
  });
  assert.ok(ms >= 60_000, `large compaction request must get the full dynamic window, got ${ms}ms`);
});

test("C: normal (non-escape) streams keep the dynamic per-MB idle", () => {
  const ms = computeDynamicIdleTimeout({
    enableThinking: true,
    parallelEscape: false,
    baseTimeoutMs: 180_000,
    payloadSize: 1_048_576, // 1MB
  });
  // 180s + 30s = 210000ms
  assert.strictEqual(ms, 210_000);
});

// --- Bug D: a Mutex acquire timeout (chat lock held by a long legitimate
// generation) classified as InternalError 500 in production — every concurrent
// request on the same chat died with internal_server_error. A busy resource is
// retryable: map to 503 ServiceUnavailable so clients wait and re-request
// instead of treating it as a server fault.
test("D: chat-lock acquire timeout classifies as ServiceUnavailable (503), not 500", () => {
  const err = new Error(
    "Mutex[chat:4047f7c0] acquire timeout after 60000ms (held by chat:4047f7c0-311 for 62813ms)",
  );
  const classified = classifyError(err);
  assert.ok(
    classified instanceof ServiceUnavailable,
    `expected ServiceUnavailable, got ${classified.constructor.name} (${classified.statusCode})`,
  );
  assert.strictEqual(classified.statusCode, 503);
  assert.ok(
    !(classified instanceof InternalError),
    "must NOT be InternalError (500)",
  );
});

test("D: non-mutex errors still fall through to the normal mapping", () => {
  const classified = classifyError(new Error("some other failure"));
  assert.ok(
    classified instanceof InternalError,
    "unrelated errors must keep the existing InternalError fallback",
  );
});

// --- Config: the chat lock budget must cover the longest legitimate
// generation (reasoning + huge context), not the old fixed 60s cap that
// produced the false 500s / acquire_deadline cascades above.
test("D: chat-lock timeout default covers long generations (>= 2 min)", () => {
  assert.ok(
    config.concurrency.chatLockTimeoutMs >= 120_000,
    `chat-lock timeout must exceed the longest normal turn, got ${config.concurrency.chatLockTimeoutMs}ms`,
  );
  assert.ok(
    config.concurrency.chatLockTimeoutMs <= 300_000,
    "chat-lock timeout must stay bounded",
  );
});

// --- E: a confirmed upstream WAF challenge is an access denial, not a
// transient 502 gateway failure. This prevents compatible clients from
// treating a terminal upstream challenge as an ordinary retryable outage.
test("E: WAF challenge classifies as terminal 403 upstream access denial", () => {
  const classified = classifyError(
    new WafChallengeError("Qwen returned an anti-bot challenge."),
  );
  assert.ok(
    classified instanceof UpstreamAccessDeniedError,
    `expected UpstreamAccessDeniedError, got ${classified.constructor.name} (${classified.statusCode})`,
  );
  assert.strictEqual(classified.statusCode, 403);
  assert.strictEqual(classified.code, "upstream_access_denied");
  assert.ok(
    !(classified instanceof UpstreamRateLimit),
    "WAF denial must not be exposed as a retryable rate limit",
  );
});

test("E: WAF upstreamCode maps completion and retryable error shapes to terminal 403", () => {
  const completionChallenge = new QwenUpstreamError(
    "Qwen returned an anti-bot challenge instead of an SSE response.",
    "waf_challenge",
    502,
  );
  const retryableChallenge = new RetryableQwenStreamError(
    "Qwen CAPTCHA challenge",
    0,
  );
  retryableChallenge.upstreamCode = "waf_challenge";

  for (const error of [completionChallenge, retryableChallenge]) {
    const classified = classifyError(error);
    assert.ok(
      classified instanceof UpstreamAccessDeniedError,
      `expected terminal access denial, got ${classified.constructor.name} (${classified.statusCode})`,
    );
    assert.strictEqual(classified.statusCode, 403);
    assert.strictEqual(classified.code, "upstream_access_denied");
    assert.ok(!(classified instanceof UpstreamRateLimit));
  }
});

// Regression: error helpers must not let a generic upstreamStatus=502 override
// the more specific, terminal WAF classification.
test("E: sendOpenAIError preserves 403 for WAF errors carrying upstreamStatus=502", async () => {
  const completionChallenge = new QwenUpstreamError(
    "Qwen returned an anti-bot challenge instead of an SSE response.",
    "waf_challenge",
    502,
  );
  const fakeContext = {
    json: (body: unknown, status: number) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  } as any;

  const response = sendOpenAIError(fakeContext, completionChallenge);
  assert.strictEqual(response.status, 403);
  const payload = await response.json();
  assert.strictEqual(payload.error.code, "upstream_access_denied");
  assert.strictEqual(payload.error.type, "permission_error");
});

// Generic upstream hints retain their existing precedence when no terminal
// access-denial classification applies.
test("E: sendOpenAIError still honors upstreamStatus=429 for non-WAF errors", async () => {
  const cooldownError: any = new Error("All accounts on cooldown");
  cooldownError.upstreamStatus = 429;
  const fakeContext = {
    json: (body: unknown, status: number) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  } as any;

  const response = sendOpenAIError(fakeContext, cooldownError);
  assert.strictEqual(response.status, 429);
  const payload = await response.json();
  assert.strictEqual(payload.error.code, "rate_limit_exceeded");
});

// A structured WAF 401 must not be mistaken for an expired session: treating
// it as unauthorized would refresh the token and replay the request against
// an explicit upstream access decision.
test("E: structured WAF 401 is not treated as expired authentication", () => {
  const waf = JSON.stringify({ success: false, data: { code: "waf_challenge" } });
  const unauthorized = JSON.stringify({ success: false, data: { code: "Unauthorized" } });

  assert.strictEqual(
    isBrowserUnauthorizedPayload(401, "application/json", waf),
    false,
    "a WAF denial must not trigger token refresh or request replay",
  );
  assert.strictEqual(
    isBrowserUnauthorizedPayload(401, "application/json", unauthorized),
    true,
    "a genuine unauthorized response must still trigger token refresh",
  );
  assert.strictEqual(
    isBrowserUnauthorizedPayload(401, "text/html", "<html>login</html>"),
    true,
    "an unstructured 401 must retain the existing auth-refresh behavior",
  );
});

// Embedded status (jul-ienfr cedcd19): an OpenAI-shaped payload error over a
// 200 transport must keep its client-actionable 400/404 instead of 502.
test("F: statusFromOpenAIError infers 400/404/429 from payload shapes", () => {
  assert.equal(statusFromOpenAIError({ status: 400, code: "invalid_parameter" }), 400);
  assert.equal(statusFromOpenAIError({ code: "model_not_found" }), 404);
  assert.equal(statusFromOpenAIError({ type: "rate_limit_exceeded" }), 429);
  assert.equal(statusFromOpenAIError({ code: "something_else" }), 502);
  assert.equal(statusFromOpenAIError(null), 502);
  assert.equal(statusFromOpenAIError({ status: 500 }), 502, "non-actionable statuses fall back");
});

test("F: parseQwenErrorPayload preserves embedded 400 and classifier honors the hint", () => {
  const parsed = parseQwenErrorPayload(
    JSON.stringify({ error: { code: "invalid_parameter", status: 400, message: "bad tier" } }),
  );
  assert.ok(parsed);
  assert.equal(parsed!.status, 400);

  const err = new RetryableQwenStreamError("Qwen retryable upstream error: invalid_parameter: bad tier", 0);
  (err as any).upstreamStatus = 400;
  (err as any).upstreamCode = "invalid_parameter";
  const classified = classifyError(err);
  assert.equal(classified.statusCode, 400, `expected 400, got ${classified.statusCode}`);

  const nf = parseQwenErrorPayload(
    JSON.stringify({ error: { code: "Not_Found", message: "model gone" } }),
  );
  assert.equal(nf!.status, 404);
});