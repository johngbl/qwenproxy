import crypto from "crypto";
import {
  getQwenHeaders,
  getBasicHeaders,
  isAuthMockEnabled,
  isTokenExpiringSoon,
} from "./auth-playwright.ts";
import { v4 as uuidv4 } from "uuid";
import {
  UpstreamRateLimit,
  ClientAbortedError,
} from "../core/errors.ts";
import { buildQwenRequestHeaders, getQwenWebVersion } from "./qwen-headers.ts";
import { qwenOrigin, qwenUrl } from "./qwen-url.ts";
import { config, type ChatMode, isLocalChatMode } from "../core/config.ts";
import { logger } from "../core/logger.ts";
import { estimateTokenCount } from "../utils/context-truncation.ts";
import type {
  PersonalizationEstimationInfo,
  TokenEstimationContext,
} from "./token-estimation-metrics.ts";
import { getDatabase } from "../core/database.ts";
import { mapClientModelToQwen } from "../core/model-alias.ts";
import {
  MAX_PAYLOAD_SIZE,
  replaceModelMetadata,
  syncModelMetadata,
} from "../core/model-registry.ts";
import { type Page, type BrowserContext } from "patchright";
import { withAccountPage, assertAntiBotHeaders, onBrowserContextCreated, isPlaywrightInitializing, isPlaywrightInitialized } from "./playwright.ts";
import { recoverBaxiaCaptcha } from "./captcha-coordinator.ts";
import { startBaxiaCaptchaWatcher } from "./captcha-solver.ts";
import { looksLikeAntiBotChallengeText } from "./media-generation.ts";
import { isAccountBusy } from "../core/account-concurrency.ts";
import { formatAsciiTimezone, sanitizeHeaderForFetch } from "../utils/timezone.ts";

// Re-exported from extracted modules for backward compatibility
export {
  isRetryableFetchErrorMessage,
  RetryableQwenStreamError,
  PersonalizationSyncError,
  WafChallengeError,
  QwenUpstreamError,
  QwenSessionExpiredError,
  QwenUpstreamUnavailableError,
  QwenNetworkError,
  getQwenErrorCode,
} from "./qwen-errors.ts";
export {
  setToolCapNotice,
  consumeToolCapNotice,
  flushLogicalThreadState,
  getLogicalThreadState,
  updateLogicalThreadState,
  updateLogicalThreadParent,
  updateSessionParent,
  invalidateLogicalThreadParent,
  clearAllSessionsForAccount,
  removeSessionByChatId,
  isChatSessionActive,
  getSessionParent,
} from "./qwen-thread-state.ts";
export type { LogicalThreadEntry } from "./qwen-thread-state.ts";
export {
  buildChatNewBody,
  isReusableUnusedChatTitle,
  releaseWarmChat,
  acquireNewQwenChatSession,
  warmQwenChatPool,
} from "./qwen-chat-pool.ts";

import {
  isRetryableFetchErrorMessage,
  RetryableQwenStreamError,
  WafChallengeError,
  QwenUpstreamError,
  QwenSessionExpiredError,
  QwenUpstreamUnavailableError,
  QwenNetworkError,
} from "./qwen-errors.ts";
import {
  clearAllSessionsForAccount,
  removeSessionByChatId,
  isChatSessionActive,
  getSessionParent,
  updateSessionParent,
} from "./qwen-thread-state.ts";
import {
  acquireNewQwenChatSession,
  releaseWarmChat,
} from "./qwen-chat-pool.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BROWSER_STREAM_BINDING = "__qwenProxyStreamEvent";
const BROWSER_ABORTERS_KEY = "__qwenProxyAborters";
/**
 * In-page gate installed before every browser operation. `baxiaCommon.js` hooks
 * `window.fetch` and mints `bx-ua`/`bx-umidtoken` for WAF-scoped URLs — but only
 * when the caller did NOT supply `bx-ua` (`isAppend()` short-circuits
 * `addNCParamToRequest`). Forwarding our captured pair therefore suppresses the
 * live-generation path and replays a banner minted on an older page load.
 *
 * The gate drops the captured pair when AWSC will inject its own, and keeps it
 * when AWSC cannot: not ready, paramsType excludes "uab", appendTo is not
 * "header", or the URL is outside the site's `checkApiPath` predicate. Getting
 * this wrong in the other direction is worse than replaying — a request with no
 * banner at all is what `preRequest` fires after its awscTimeout expires.
 */
const ANTI_BOT_GATE_KEY = "__qwenProxyAntiBotGate";
export const ANTI_BOT_GATE_SOURCE = `(function () {
  var g = globalThis;
  if (typeof g["${ANTI_BOT_GATE_KEY}"] === "function") return true;
  g["${ANTI_BOT_GATE_KEY}"] = function (url, headers) {
    var unchanged = { headers: headers, source: "captured", covered: false, moduleReady: false, reason: "no-store" };
    try {
      var baxia = g.__baxia__ || {};
      if (!baxia.options && !baxia.getFYModule && !baxia.postFYModule) return unchanged;
      var opts = baxia.options || {};
      var cap = opts.checkApiPath;
      var covered = false;
      if (typeof cap === "function") {
        covered = !!cap(url);
      } else if (Array.isArray(cap)) {
        for (var i = 0; i < cap.length; i++) {
          try { if (cap[i](url)) { covered = true; break; } } catch (e) {}
        }
      }
      var moduleReady = !!(baxia.getFYModule || baxia.postFYModule);
      // Presence is not readiness: awsc.js installs getFYToken early and it
      // returns "defaultFY1_..."/"default_not_loaded" until init completes.
      // Probing it is the only signal that matches what the WAF would receive;
      // our probe value is discarded and AWSC regenerates for the real request.
      var liveBanner = "";
      try {
        var post = baxia.postFYModule;
        if (post && typeof post.getFYToken === "function") {
          liveBanner = String(post.getFYToken(url) || "");
        }
      } catch (e) {}
      var bannerLive = liveBanner.length > 8 && liveBanner.lastIndexOf("default", 0) !== 0;
      var paramsType = opts.paramsType;
      var appendsUa = !paramsType ||
        (Array.isArray(paramsType)
          ? paramsType.indexOf("uab") > -1
          : String(paramsType).indexOf("uab") > -1);
      var appendToHeader = !opts.appendTo || opts.appendTo === "header";
      unchanged.covered = covered;
      unchanged.moduleReady = moduleReady;
      unchanged.bannerLive = bannerLive;
      unchanged.reason = !covered ? "not-covered"
        : !moduleReady ? "no-module"
        : !bannerLive ? "banner-not-live"
        : !appendsUa ? "paramsType"
        : !appendToHeader ? "appendTo"
        : "ok";
      if (unchanged.reason !== "ok") return unchanged;
      var next = {};
      for (var key in headers) {
        if (!Object.prototype.hasOwnProperty.call(headers, key)) continue;
        var lower = String(key).toLowerCase();
        if (lower === "bx-ua" || lower === "bx-umidtoken") continue;
        next[key] = headers[key];
      }
      return { headers: next, source: "awsc", covered: true, moduleReady: true, bannerLive: true, reason: "ok" };
    } catch (e) {
      return unchanged;
    }
  };
  return true;
})()`;

async function installAntiBotGate(page: Page): Promise<void> {
  if (!config.qwen.letAwscMintUa) return;
  // The gate must live in the MAIN world next to `window.__baxia__`. Playwright's
  // `page.evaluate` runs in an isolated utility world (verified live: a marker
  // planted via addScriptTag is invisible to evaluate but visible over CDP), and
  // evaluating there finds an empty store forever — the gate then always falls
  // back to the captured pair, which is exactly the replay we are removing.
  const main = await evaluateInMainWorld(page, ANTI_BOT_GATE_SOURCE);
  if (main.ok) return;
  try {
    await page.evaluate(ANTI_BOT_GATE_SOURCE);
  } catch {
    // Page may be navigating; the fetch path falls back to the captured pair.
  }
}

// ─── Main-world evaluation (CDP) ────────────────────────────────────────────
// `baxiaCommon.js` hooks `window.fetch` in the main world. A completion fetch
// issued via `page.evaluate` runs in Playwright's isolated world and bypasses
// that hook entirely — which is why the proxy had to replay a captured bx-ua.
// CDP `Runtime.evaluate` without a contextId targets the frame's main world,
// where the hook (and the exposed stream binding) are live. Sessions are
// cached per page; any failure degrades to the isolated-world evaluate path.

type MainWorldSession = {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
};

const mainWorldSessions = new WeakMap<object, Promise<MainWorldSession | null>>();

async function getMainWorldSession(page: Page): Promise<MainWorldSession | null> {
  const key = page as unknown as object;
  const existing = mainWorldSessions.get(key);
  if (existing) return existing;
  const created = (async (): Promise<MainWorldSession | null> => {
    try {
      const context = page.context();
      const newCDPSession = (context as any)?.newCDPSession;
      if (typeof newCDPSession !== "function") return null;
      return (await newCDPSession.call(context, page)) as MainWorldSession;
    } catch {
      return null;
    }
  })();
  mainWorldSessions.set(key, created);
  return created;
}

async function evaluateInMainWorld(
  page: Page,
  expression: string,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const session = await getMainWorldSession(page);
  if (!session) return { ok: false, error: "no-cdp-session" };
  try {
    const result = await session.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result?.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        "main-world evaluation failed";
      return { ok: false, error: String(description).slice(0, 300) };
    }
    return { ok: true, value: result?.result?.value };
  } catch (error) {
    mainWorldSessions.delete(page as unknown as object);
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * In-page stream body as a source string so the identical code can run in the
 * main world (CDP, where AWSC mints) or the isolated world (page.evaluate
 * fallback, captured pair). The function starts the fetch fire-and-forget and
 * returns true immediately; chunks flow back through the exposed binding.
 */
export const BROWSER_STREAM_SOURCE = `function (P) {
  var url = P.url, method = P.method, headers = P.headers, body = P.body;
  var referrer = P.referrer, requestId = P.requestId;
  var bindingName = P.bindingName, abortersKey = P.abortersKey;
  var flushBytes = P.flushBytes, flushMs = P.flushMs, timeoutMs = P.timeoutMs;
  var globalObject = globalThis;
  var notify = globalObject[bindingName];
  if (typeof notify !== "function") {
    throw new Error("Qwen browser stream binding is unavailable");
  }
  var aborters = globalObject[abortersKey];
  if (!aborters) {
    aborters = new Map();
    globalObject[abortersKey] = aborters;
  }
  var abortController = new AbortController();
  aborters.set(requestId, abortController);
  var timeoutId = setTimeout(function () { abortController.abort(); }, timeoutMs);

  var outgoingHeaders = headers;
  var antiBotSource = "captured";
  var antiBotReason = "gate-missing";
  try {
    var gate = globalThis.__qwenProxyAntiBotGate;
    if (typeof gate === "function") {
      var resolved = gate(url, headers);
      outgoingHeaders = resolved.headers || headers;
      antiBotSource = resolved.source || "captured";
      antiBotReason = resolved.reason || "unknown";
    }
  } catch (e) {
    outgoingHeaders = headers;
    antiBotReason = "gate-threw";
  }

  void (async function () {
    try {
      var init = {
        method: method,
        credentials: "include",
        headers: outgoingHeaders,
        body: body,
        signal: abortController.signal,
      };
      if (referrer) init.referrer = referrer;
      var response = await fetch(url, init);
      clearTimeout(timeoutId);

      await notify(requestId, {
        type: "headers",
        status: response.status,
        contentType: response.headers.get("content-type") || "",
        antiBot: antiBotSource,
        antiBotReason: antiBotReason,
      });

      if (!response.body) {
        await notify(requestId, { type: "done" });
        return;
      }

      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var buffered = "";
      var lastFlushAt = Date.now();
      var firstChunkSent = false;

      while (true) {
        var read = await reader.read();
        if (read.done) break;
        if (!read.value) continue;
        buffered += decoder.decode(read.value, { stream: true });
        if (!firstChunkSent || buffered.length >= flushBytes || Date.now() - lastFlushAt >= flushMs) {
          var data = buffered;
          buffered = "";
          firstChunkSent = true;
          lastFlushAt = Date.now();
          await notify(requestId, { type: "chunk", data: data });
        }
      }

      buffered += decoder.decode();
      if (buffered) {
        await notify(requestId, { type: "chunk", data: buffered });
      }
      await notify(requestId, { type: "done" });
    } catch (error) {
      clearTimeout(timeoutId);
      try {
        await notify(requestId, {
          type: "error",
          message: error && error.message ? error.message : String(error),
          errorName: error && error.name ? error.name : undefined,
        });
      } catch (e2) {}
    } finally {
      if (aborters) aborters.delete(requestId);
    }
  })();

  return true;
}`;

// Steady-state bridge batching. The first chunk always flushes immediately
// (see the !firstChunkSent bypass in the in-page reader), so these only govern
// mid-stream latency: 4KB/25ms held tokens behind a buffer the client writer
// (8KB/3ms) would have flushed anyway. 512B/8ms matches ~2-3 SSE events per CDP
// hop — invisible to the WAF (bytes-per-hop is not a signal) and strictly
// faster for the client.
const BROWSER_STREAM_FLUSH_BYTES = 512;
const BROWSER_STREAM_FLUSH_MS = 8;
const METADATA_TIMEOUT_PER_PAYLOAD_MB_MS = 10_000;
const POST_CAPTCHA_METADATA_GRACE_MS = 20_000;

type BrowserStreamEvent = {
  type: "headers" | "chunk" | "done" | "error";
  status?: number;
  contentType?: string;
  data?: string;
  message?: string;
  errorName?: string;
  /** Which anti-bot source produced the request: "awsc" (live) or "captured". */
  antiBot?: string;
  /** Why the gate kept the captured pair (covered/bannerLive/... diagnostics). */
  antiBotReason?: string;
};

interface BrowserStreamMetadata {
  status: number;
  contentType: string;
  antiBot?: string;
  antiBotReason?: string;
}

interface BrowserStreamState {
  accountId?: string;
  chunks: Uint8Array[];
  done: boolean;
  error: Error | null;
  metadata: BrowserStreamMetadata | null;
  waiters: Set<() => void>;
}

const browserStreamStates = new Map<string, BrowserStreamState>();
const browserStreamBindingPages = new WeakSet<object>();
const browserStreamBindingContexts = new WeakSet<object>();

/**
 * Whether the account currently has an in-flight browser stream. Captcha
 * recovery uses this to avoid navigating the page that is feeding a live
 * stream (it opens an ephemeral tab instead).
 */
export function hasActiveBrowserStreamsForAccount(accountId: string): boolean {
  for (const state of browserStreamStates.values()) {
    if (state.accountId === accountId && !state.done) {
      return true;
    }
  }
  return false;
}

/**
 * Abort all active browser streams for an account immediately.
 * Called when an account page is navigated by captcha recovery, closed, or reset,
 * so in-flight streams fail fast (retryable) instead of stalling for minutes.
 */
export function abortActiveBrowserStreamsForAccount(
  accountId: string,
  reason = "Account browser stream interrupted (page context unloaded)",
): number {
  let count = 0;
  for (const [requestId, state] of browserStreamStates) {
    if (state.accountId === accountId && !state.done) {
      count++;
      handleBrowserStreamEvent(requestId, {
        type: "error",
        message: reason,
        errorName: "AbortError",
      });
    }
  }
  if (count > 0) {
    logger.debug("[Qwen] Aborted active browser streams for account", {
      accountId,
      count,
      reason,
    });
  }
  return count;
}

export async function registerBrowserContextStreamBinding(
  context: BrowserContext,
): Promise<void> {
  if (browserStreamBindingContexts.has(context)) return;
  browserStreamBindingContexts.add(context);
  try {
    await context.exposeFunction(
      BROWSER_STREAM_BINDING,
      (requestId: string, event: BrowserStreamEvent) => {
        handleBrowserStreamEvent(requestId, event);
      },
    );
  } catch (error) {
    logger.warn("[Qwen] Failed to register stream binding on context", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

onBrowserContextCreated((context) => {
  void registerBrowserContextStreamBinding(context);
});

function wakeBrowserStreamState(state: BrowserStreamState): void {
  const waiters = Array.from(state.waiters);
  state.waiters.clear();
  for (const wake of waiters) wake();
}

function handleBrowserStreamEvent(
  requestId: string,
  event: BrowserStreamEvent,
): void {
  const state = browserStreamStates.get(requestId);
  if (!state) return;

  if (event.type === "headers") {
    state.metadata = {
      status: event.status ?? 0,
      contentType: event.contentType ?? "",
      ...(event.antiBot ? { antiBot: event.antiBot } : {}),
      ...(event.antiBotReason ? { antiBotReason: event.antiBotReason } : {}),
    };
  } else if (event.type === "chunk" && typeof event.data === "string") {
    if (event.data.length > 0) {
      state.chunks.push(Buffer.from(event.data, "utf8"));
    }
  } else if (event.type === "done") {
    state.done = true;
  } else if (event.type === "error") {
    state.error = browserStreamError(
      event.message || "Browser Qwen stream failed",
      event.errorName,
    );
    state.done = true;
  }

  wakeBrowserStreamState(state);
}

async function ensureBrowserStreamBinding(page: Page): Promise<void> {
  // Install the anti-bot gate before anything can fetch from this page; a
  // completion issued without it replays the cached banner.
  await installAntiBotGate(page);
  const context = page.context();
  if (!browserStreamBindingContexts.has(context)) {
    await registerBrowserContextStreamBinding(context);
  }
  if (browserStreamBindingPages.has(page)) return;
  try {
    await page.exposeFunction(
      BROWSER_STREAM_BINDING,
      (requestId: string, event: BrowserStreamEvent) => {
        handleBrowserStreamEvent(requestId, event);
      },
    );
  } catch {
    // If context-level binding is already present, page-level expose may throw or no-op.
  }
  browserStreamBindingPages.add(page);
}

function browserStreamError(message: string, errorName?: string): Error {
  const normalizedMessage = message || "Browser Qwen stream failed";
  if (errorName === "AbortError") {
    const abortError = new DOMException(normalizedMessage, "AbortError");
    return abortError;
  }
  return new QwenNetworkError(normalizedMessage);
}

async function waitForBrowserStreamMetadata(
  requestId: string,
  timeoutMs: number,
): Promise<BrowserStreamMetadata> {
  const state = browserStreamStates.get(requestId);
  if (!state) {
    throw new Error("Browser Qwen stream state was lost before response headers");
  }

  const waitForStateChange = new Promise<void>((resolve) => {
    state.waiters.add(resolve);
    if (state.metadata || state.error || state.done) {
      state.waiters.delete(resolve);
      resolve();
    }
  });

  while (!state.metadata && !state.error && !state.done) {
    await waitForStateChange;
    if (!state.metadata && !state.error && !state.done) {
      return waitForBrowserStreamMetadata(requestId, timeoutMs);
    }
  }

  if (state.metadata) return state.metadata;
  throw state.error ?? new Error(
    `Browser Qwen stream ended before response headers after ${timeoutMs}ms`,
  );
}

/**
 * Idle timeout for an upstream stream, derived from model type, payload size
 * and whether the stream is an auxiliary parallel-escape request.
 *
 * Base: REASONING_MODEL_TIMEOUT when thinking, IDLE_STREAM_TIMEOUT otherwise;
 * +30s per MB of payload.
 *
 * Auxiliary (parallel-escape) streams serve a small request (e.g. a chat
 * title) that generates in seconds; a SHORT cap frees the account slot fast
 * when the upstream never sends the SSE terminal. The tight cap must ONLY
 * apply to NON-thinking models: thinking streams legitimately pause >15s
 * between reasoning chunks, and a 15s cap killed a 564KB full-replay in
 * production (log 2026-08-21, etimedout idle after 15000ms on qwen3.8-max).
 */
export function computeDynamicIdleTimeout(opts: {
  enableThinking: boolean;
  parallelEscape?: boolean;
  baseTimeoutMs: number;
  payloadSize: number;
}): number {
  const payloadMB = opts.payloadSize / (1024 * 1024);
  const dynamic = opts.baseTimeoutMs + Math.ceil(payloadMB * 30_000);
  // The tight 15s cap is ONLY for small auxiliary requests (e.g. title generation).
  // Larger parallel requests (such as Zed/OMP context compaction with big history)
  // need the full dynamic timeout so they do not time out at 15s.
  if (opts.parallelEscape && !opts.enableThinking && opts.payloadSize < 16_384) {
    return Math.min(15_000, dynamic);
  }
  return dynamic;
}

function addIdleTimeoutToStream(
  stream: ReadableStream<Uint8Array>,
  controller: AbortController,
  idleTimeoutMs: number,
  label: string,
  onTimeout?: () => void,
  onDone?: () => void,
  /**
   * Stricter deadline for the FIRST chunk only (thinking models idle at
   * REASONING_MODEL_TIMEOUT = 600s by default; a stream that produced NOTHING
   * in that window is almost certainly dead, and holding the account slot for
   * 10 minutes stalls the whole session). After the first chunk the normal
   * idleTimeoutMs governs gaps. Aborts here are retryable (etimedout marker).
   */
  firstChunkDeadlineMs?: number,
): ReadableStream<Uint8Array> {
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let wrapperController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let firstChunkSeen = false;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const currentIdleMs = () =>
    firstChunkSeen || firstChunkDeadlineMs === undefined
      ? idleTimeoutMs
      : firstChunkDeadlineMs;

  const resetIdleTimer = () => {
    clearIdleTimer();
    const timeoutMs = currentIdleMs();
    idleTimer = setTimeout(() => {
      // The `etimedout` marker lets retry-policy (isNetworkLikeError) treat a
      // stalled upstream as a retryable network failure instead of a terminal
      // 500, so the bridge auto-rotates to another account mid-stream.
      const message = `${label} etimedout (${firstChunkSeen ? "idle" : "first-chunk"} timeout after ${timeoutMs}ms without upstream data)`;
      clearIdleTimer();
      controller.abort();
      onTimeout?.();
      // Best-effort cleanup of the upstream source.
      try {
        void stream.cancel(message).catch(() => {});
      } catch {}
      // Error the WRAPPED stream so the bridge's pending read() rejects
      // immediately. Without this, a page/fetch that ignores abort keeps the
      // read pending forever: the stream slot stays held, later requests queue
      // with timeout=unbounded, and no further timeout can ever fire (the
      // timer is one-shot per pull).
      try {
        wrapperController?.error(new Error(message));
      } catch {}
      // Belt-and-braces: settle a pending read on the wrapper's own reader.
      try {
        void reader?.cancel(message).catch(() => {});
      } catch {}
    }, timeoutMs);
  };

  return new ReadableStream<Uint8Array>({
    start() {
      reader = stream.getReader();
      resetIdleTimer();
    },
    async pull(streamController) {
      wrapperController = streamController;
      try {
        if (!reader) throw new Error("Stream reader was not initialized");
        const { done, value } = await reader.read();
        if (done) {
          clearIdleTimer();
          onDone?.();
          streamController.close();
          return;
        }
        firstChunkSeen = true;
        resetIdleTimer();
        streamController.enqueue(value);
      } catch (error) {
        clearIdleTimer();
        onDone?.();
        streamController.error(error);
      }
    },
    cancel(reason) {
      clearIdleTimer();
      onDone?.();
      return reader ? reader.cancel(reason) : stream.cancel(reason);
    },
  });
}

export interface QwenMessage {
  id: string | null;
  fid: string;
  parentId: string | null;
  childrenIds: string[];
  role: string;
  content: string;
  user_action: string;
  files: any[];
  timestamp: number;
  models: string[];
  model: string;
  chat_type: string;
  feature_config: {
    thinking_enabled: boolean;
    output_schema: string;
    research_mode: string;
    auto_thinking: boolean;
    thinking_mode: string;
    thinking_format?: string;
    auto_search: boolean;
  };
  extra: {
    meta: {
      subChatType: string;
    };
  };
  sub_chat_type: string;
  parent_id: string | null;
}

export interface QwenPayload {
  stream: boolean;
  version: string;
  incremental_output: boolean;
  stream_options?: { include_usage: boolean };
  chatId?: string | null;
  chat_id: string | null;
  parentId?: string;
  chat_mode: string;
  model: string;
  parent_id: string | null;
  messages: QwenMessage[];
  timestamp: number;
}

export interface PublicQwenModel {
  id: string;
  name: string;
  object: "model";
  owned_by: string;
  created: number;
  context_window?: number;
  capabilities?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  info?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  modality?: string[];
  chat_type?: string[];
  think_skip?: Record<string, unknown>;
  is_active?: boolean;
  [key: string]: unknown;
}

const MODEL_CACHE_TTL_MS = 60 * 60 * 1000;
const modelsCache = new Map<
  string,
  { models: PublicQwenModel[]; fetchedAt: number }
>();

export function getAnyCachedQwenModels(): PublicQwenModel[] | undefined {
  for (const entry of modelsCache.values()) {
    if (entry.models && entry.models.length > 0) {
      return entry.models;
    }
  }
  return undefined;
}
const nativeToolsDisabled = new Set<string>();
const disablingNativeToolsInProgress = new Set<string>();
const lastSyncedPersonalizationHashes = new Map<string, string>();

// Direct-fetch circuit breaker for the personalization settings API. A raw
// Node fetch to chat.qwen.ai can be WAF-blocked (baxia/captcha challenge) in
// some environments; after N consecutive block-like responses we open the
// breaker for that account and route personalization through the browser (the
// guaranteed WAF-safe transport) until the app restarts. This keeps the fast
// direct path primary while never letting a WAF block cost a round-trip on
// every sync.
const directSettingsFetchConsecutiveFailures = new Map<string, number>();
const DIRECT_SETTINGS_FETCH_BLOCK_THRESHOLD = 2;
const directSettingsFetchBlocked = new Set<string>();
const DIRECT_SETTINGS_FETCH_TIMEOUT_MS = 10_000;

const activePersonalizationByAccount = new Map<
  string,
  PersonalizationEstimationInfo
>();

function getPersonalizationHashFromDb(accountId: string): string | null {
  try {
    const db = getDatabase();
    const row = db
      .prepare(
        "SELECT instruction_hash FROM personalization_cache WHERE account_id = ?",
      )
      .get(accountId) as { instruction_hash: string } | undefined;
    return row?.instruction_hash ?? null;
  } catch {
    return null;
  }
}

function setPersonalizationHashInDb(accountId: string, hash: string): void {
  try {
    const db = getDatabase();
    db.prepare(
      `
      INSERT INTO personalization_cache (account_id, instruction_hash, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(account_id) DO UPDATE SET instruction_hash = excluded.instruction_hash, updated_at = excluded.updated_at
    `,
    ).run(accountId, hash);
  } catch (err) {
    console.error(
      `[Qwen] Failed to persist personalization hash for ${accountId}:`,
      (err as Error).message,
    );
  }
}
export function clearPersonalizationDbCache(accountId?: string): number {
  try {
    const db = getDatabase();
    if (accountId) {
      const info = db
        .prepare("DELETE FROM personalization_cache WHERE account_id = ?")
        .run(accountId);
      lastSyncedPersonalizationHashes.delete(accountId);
      activePersonalizationByAccount.delete(accountId);
      return info.changes;
    }
    const info = db.prepare("DELETE FROM personalization_cache").run();
    lastSyncedPersonalizationHashes.clear();
    activePersonalizationByAccount.clear();
    return info.changes;
  } catch {
    return 0;
  }
}

function shortContentHash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function shortAccountId(accountId: string): string {
  const normalized = accountId.trim();
  return normalized.length > 12 ? normalized.slice(0, 12) : normalized;
}

function textSize(value: unknown): {
  chars: number | null;
  bytes: number | null;
  hash: string | null;
} {
  if (typeof value !== "string") {
    return { chars: null, bytes: null, hash: null };
  }
  return {
    chars: value.length,
    bytes: Buffer.byteLength(value, "utf8"),
    hash: shortContentHash(value),
  };
}

function rememberActivePersonalization(
  accountId: string,
  instruction: string,
  metadata: {
    model?: string;
    toolsCount?: number;
  },
  source: PersonalizationEstimationInfo["source"],
): void {
  const size = textSize(instruction);
  if (size.chars === null || size.bytes === null || !size.hash) return;

  activePersonalizationByAccount.set(accountId, {
    accountId,
    model: metadata.model ?? null,
    toolCount: metadata.toolsCount ?? 0,
    chars: size.chars,
    bytes: size.bytes,
    hash: size.hash,
    estimatedTokens: estimateTokenCount(instruction),
    source,
    updatedAt: Date.now(),
  });
}

function getActivePersonalizationInfo(
  accountId: string,
): PersonalizationEstimationInfo | null {
  return activePersonalizationByAccount.get(accountId) ?? null;
}

export function buildCapturedQwenHeaders(
  headers: Record<string, string>,
  options: {
    chatSessionId?: string | null;
    referer?: string;
    extra?: Record<string, string>;
  } = {},
): Record<string, string> {
  assertAntiBotHeaders(headers, "Qwen request");
  return buildQwenRequestHeaders({
    cookie: headers["cookie"],
    userAgent: headers["user-agent"],
    bxUa: headers["bx-ua"],
    bxUmidtoken: headers["bx-umidtoken"],
    bxV: headers["bx-v"],
    secChUa: headers["sec-ch-ua"] || undefined,
    secChUaMobile: headers["sec-ch-ua-mobile"] || undefined,
    secChUaPlatform: headers["sec-ch-ua-platform"] || undefined,
    version: headers["version"] || undefined,
    chatSessionId: options.chatSessionId,
    extra: {
      ...(options.referer ? { Referer: options.referer } : {}),
      ...(options.extra || {}),
    },
  });
}


// Per-account stream slots: a counting semaphore capped by
// config.concurrency.maxStreamsPerAccount (NOT a capacity-1 mutex). The browser
// relay multiplexes concurrent streams on one page via reqId (browserStreamStates),
// so serializing to 1 here silently overrode the lease cap and made
// ACCOUNT_MAX_CONCURRENT_STREAMS>1 unreachable (the second stream queued behind
// the first's whole generation). FIFO handoff on release keeps the old
// leak-recovery semantics (release is idempotent; a dropped stream still blocks
// its slot until cancel/idle-timeout frees it — same as before).
export const STREAM_SLOT_MAX_HOLD_MS = 30 * 60 * 1000; // 30 minutes

interface AccountStreamSlots {
  activeSlots: Map<number, number>; // slotId -> startedAt
  queue: Array<(releaseFn: () => void) => void>;
}
const accountStreamMutexes = new Map<string, AccountStreamSlots>();
let nextStreamSlotId = 1;

export function getAccountStreamMutex(
  accountId: string,
): AccountStreamSlots {
  let slots = accountStreamMutexes.get(accountId);
  if (!slots) {
    slots = { activeSlots: new Map(), queue: [] };
    accountStreamMutexes.set(accountId, slots);
  }
  return slots;
}

function streamSlotCapacity(): number {
  return Math.max(1, config.concurrency.maxStreamsPerAccount);
}

function createStreamSlotRelease(slots: AccountStreamSlots, slotId: number): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slots.activeSlots.delete(slotId);
    const next = slots.queue.shift();
    if (next) {
      // Hand the slot directly to the waiter (FIFO), same as the old mutex.
      const nextId = nextStreamSlotId++;
      slots.activeSlots.set(nextId, Date.now());
      next(createStreamSlotRelease(slots, nextId));
    }
  };
}

export function sweepStaleAccountStreamSlots(maxHoldMs: number = STREAM_SLOT_MAX_HOLD_MS): number {
  const now = Date.now();
  let sweptCount = 0;
  for (const [accountId, slots] of accountStreamMutexes.entries()) {
    for (const [slotId, startedAt] of Array.from(slots.activeSlots.entries())) {
      if (now - startedAt >= maxHoldMs) {
        logger.warn(
          `[Qwen] Force-releasing stale stream slot | account=${accountId} | slotId=${slotId} | heldFor=${now - startedAt}ms | maxHold=${maxHoldMs}ms`,
        );
        slots.activeSlots.delete(slotId);
        sweptCount++;
        const next = slots.queue.shift();
        if (next) {
          const nextId = nextStreamSlotId++;
          slots.activeSlots.set(nextId, now);
          next(createStreamSlotRelease(slots, nextId));
        }
      }
    }
  }
  return sweptCount;
}

let staleSlotSweeperTimer: NodeJS.Timeout | null = null;

export function ensureStaleSlotSweeperStarted(): void {
  if (staleSlotSweeperTimer) return;
  staleSlotSweeperTimer = setInterval(() => {
    try {
      sweepStaleAccountStreamSlots();
    } catch (err) {
      logger.error("[Qwen] Error in stale stream slot sweeper", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, 60_000);
  staleSlotSweeperTimer.unref();
}

export function stopStaleSlotSweeperForTests(): void {
  if (staleSlotSweeperTimer) {
    clearInterval(staleSlotSweeperTimer);
    staleSlotSweeperTimer = null;
  }
}

export async function acquireAccountStreamLock(accountId: string): Promise<() => void> {
  ensureStaleSlotSweeperStarted();
  const slots = getAccountStreamMutex(accountId);
  if (slots.activeSlots.size < streamSlotCapacity()) {
    const slotId = nextStreamSlotId++;
    slots.activeSlots.set(slotId, Date.now());
    return Promise.resolve(createStreamSlotRelease(slots, slotId));
  }
  return new Promise<() => void>((resolve) => {
    slots.queue.push((releaseFn) => resolve(releaseFn));
  });
}

const QWEN_SAFE_SETTINGS_PATCH = {
  ui: {
    autoTags: false,
    largeTextAsFile: false,
    splitLargeChunks: false,
    title: {
      auto: false,
    },
    notificationEnabled: false,
  },
  mcp_remind: false,
  mcp: {
    "code-interpreter": false,
    "fire-crawl": false,
    amap: false,
    "image-generation": false,
  },
  memory: {
    enable_memory: false,
    enable_history_memory: false,
    memory_version_reminder: false,
  },
  tools_enabled: {
    web_extractor: false,
    web_search_image: false,
    web_search: false,
    image_gen_tool: false,
    code_interpreter: false,
    history_retriever: false,
    image_edit_tool: false,
    bio: false,
    image_zoom_in_tool: false,
    image_search: false,
  },
  extension: {
    show_guide: false,
  },
} as const;

const QWEN_SAFE_SETTINGS_HASH = crypto
  .createHash("sha256")
  .update(JSON.stringify(QWEN_SAFE_SETTINGS_PATCH))
  .digest("hex")
  .slice(0, 12);

export function buildQwenSettingsUpdatePayload(
  currentSettings: any,
  instruction: string,
): Record<string, unknown> {
  const currentPersonalization =
    currentSettings?.personalization &&
    typeof currentSettings.personalization === "object"
      ? currentSettings.personalization
      : {};

  const hasInstruction = instruction.trim().length > 0;

  return {
    personalization: {
      ...currentPersonalization,
      name: "",
      description:
        currentPersonalization.description === undefined
          ? null
          : currentPersonalization.description,
      style: null,
      instruction,
      enable_for_new_chat: hasInstruction,
    },
  };
}

export async function readJsonTextResponse(
  response: Response,
  options: { strict?: boolean } = {},
): Promise<{ raw: string; json: any }> {
  const raw = await response.text();
  if (!raw) {
    return { raw, json: null };
  }

  // Pre-check HTTP status: upstream gateways (like Alibaba GA) returning 502/503/504
  // with an HTML body (e.g. <html><head><title>502 Bad Gateway</title>...) will fail JSON.parse.
  // In strict mode on a non-ok response with non-JSON/HTML, throw an upfront descriptive upstream error
  // rather than a cryptic SyntaxError ("Unexpected token '<'").
  if (!response.ok && (raw.trimStart().startsWith("<") || response.status >= 500)) {
    if (options.strict) {
      const { QwenUpstreamError } = await import("./qwen-errors.ts");
      throw new QwenUpstreamError(
        `Upstream gateway error ${response.status} ${response.statusText}: ${raw.substring(0, 200)}`,
        "UpstreamGatewayError",
        response.status >= 500 ? 502 : response.status,
      );
    }
    return { raw, json: null };
  }

  try {
    return { raw, json: JSON.parse(raw) };
  } catch (error) {
    if (options.strict) {
      throw error;
    }
    return { raw, json: null };
  }
}

async function withQwenBrowserPage<T>(
  accountId: string,
  fn: (page: Page) => Promise<T>,
  targetPath?: string,
  operationTimeoutMs = config.timeouts.page,
  recoverOnTimeout = true,
): Promise<T> {
  // When targetPath is omitted, any page under the Qwen origin can run the
  // in-page evaluate/fetch without an expensive, stream-breaking page.goto.
  // Only navigate when targetPath is explicitly provided or when the page is not
  // on the Qwen origin yet (e.g. about:blank).
  const targetUrl = qwenUrl(targetPath || "/");
  const targetOrigin = new URL(targetUrl).origin;
  const normalizedTargetPath = targetPath
    ? new URL(targetUrl).pathname.replace(/\/+$/, "") || "/"
    : null;

  return withAccountPage(
    accountId,
    async (page) => {
      let currentOrigin = "";
      let currentPath = "";
      try {
        const currentUrl = new URL(page.url());
        currentOrigin = currentUrl.origin;
        currentPath = currentUrl.pathname.replace(/\/+$/, "") || "/";
      } catch {
        // Navigate below when the current page has no usable URL.
      }

      const isPunishPage = page.url().includes("_____tmd_____/punish");
      const needsNavigation =
        currentOrigin !== targetOrigin ||
        isPunishPage ||
        (normalizedTargetPath !== null && currentPath !== normalizedTargetPath);

      if (needsNavigation) {
        try {
          await page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: Math.min(config.timeouts.navigation, operationTimeoutMs),
          });
        } catch (err: any) {
          // If navigation was aborted because page reached target origin or redirect finished, ignore benign abort
          if (err?.message?.includes("ERR_ABORTED") && page.url().startsWith(targetOrigin)) {
            // benign navigation interruption
          } else {
            throw err;
          }
        }
      }

      return fn(page);
    },
    operationTimeoutMs,
    Math.max(60_000, operationTimeoutMs),
    recoverOnTimeout,
  );
}



/**
 * Build minimal headers for browser-side fetch. The browser automatically
 * adds Cookie, User-Agent, Origin, Referer, and sec-* headers, so we only
 * pass the anti-bot tokens and metadata that the browser cannot infer.
 */
export function getBrowserFetchHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const browserAllowedHeaders = new Set([
    "accept",
    "content-type",
    "authorization",
    "bx-ua",
    "bx-umidtoken",
    "bx-v",
    "source",
    "version",
    "timezone",
    "x-request-id",
    "x-accel-buffering",
  ]);

  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (browserAllowedHeaders.has(name.toLowerCase())) {
      result[name] = sanitizeHeaderForFetch(String(value ?? ""));
    }
  }
  return result;
}

interface BrowserTextResponse {
  status: number;
  contentType: string;
  raw: string;
}

export function isBrowserUnauthorizedPayload(status: number, contentType: string, raw: string): boolean {
  if (!raw) return status === 401;
  const ct = (contentType || "").toLowerCase();
  const looksJson = ct.includes("json") || raw.trimStart().startsWith("{");
  if (!looksJson) return status === 401;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.success !== false) return status === 401;
    const code = String(parsed.data?.code || parsed.code || "").toLowerCase();
    // A structured WAF denial is NOT an expired session: refreshing the
    // token and replaying would churn auth state against an explicit
    // upstream access decision. Unstructured 401s keep the refresh path.
    if (code === "waf_challenge") return false;
    if (status === 401) return true;
    const details = String(
      parsed.data?.details || parsed.details || parsed.message || "",
    ).toLowerCase();
    return (
      code === "unauthorized" ||
      code === "unauthenticated" ||
      details.includes("token has expired") ||
      details.includes("session has expired") ||
      details.includes("please log in again") ||
      details.includes("please sign in again") ||
      details.includes("401")
    );
  } catch {
    return status === 401;
  }
}

/** Structured upstream WAF denial marker on a JSON payload ({code:"waf_challenge"}). */
export function isStructuredWafChallengePayload(json: unknown): boolean {
  if (!json || typeof json !== "object") return false;
  const record = json as Record<string, any>;
  const code = String(record.data?.code || record.code || "").toLowerCase();
  return code === "waf_challenge";
}

export async function requestQwenTextInBrowser(
  accountId: string | undefined,
  method: "GET" | "POST" | "DELETE",
  path: string,
  headers: Record<string, string>,
  body?: string,
  options: {
    settingsPage?: boolean;
    referrer?: string;
    timeoutMs?: number;
    /**
     * Best-effort operations (e.g. the post-disconnect stop) must not trigger
     * the aggressive stuck-mutex recovery: the mutex is legitimately held by the
     * NEW request that superseded this one, and closing the context / resetting
     * the profile would kill the account for a healthy in-flight generation.
     */
    noMutexRecovery?: boolean;
  } = {},
): Promise<Response> {
  const url = qwenUrl(path);

  // Mock tests intentionally use Node fetch and do not initialize a browser.
  if (isAuthMockEnabled()) {
    return fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
  }

  if (!accountId) {
    throw new Error("A Qwen account is required for browser request");
  }

  const browserHeaders = getBrowserFetchHeaders(headers);
  if (
    body !== undefined &&
    !Object.keys(browserHeaders).some(
      (name) => name.toLowerCase() === "content-type",
    )
  ) {
    browserHeaders["Content-Type"] = "application/json";
  }

  const updateBrowserAuthHeader = (token: string | undefined) => {
    if (!token) return;
    const clean = token.replace(/^Bearer\s+/i, "").trim();
    if (!clean) return;
    let updated = false;
    for (const key of Object.keys(browserHeaders)) {
      if (key.toLowerCase() === "authorization") {
        browserHeaders[key] = `Bearer ${clean}`;
        updated = true;
      }
    }
    if (!updated) {
      browserHeaders["Authorization"] = `Bearer ${clean}`;
    }
  };

  const evaluateRequest = (page: Page) =>
    page.evaluate(
      async ({ url, method, headers, body, referrer, timeoutMs, tz, version }: {
        url: string;
        method: "GET" | "POST" | "DELETE";
        headers: Record<string, string>;
        body?: string;
        referrer?: string;
        timeoutMs: number;
        tz: string;
        version: string;
      }): Promise<BrowserTextResponse> => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
          let response = await fetch(url, {
            method,
            credentials: "include",
            headers,
            body,
            signal: controller.signal,
            ...(referrer ? { referrer } : {}),
          });
          let contentType = response.headers.get("content-type") || "";
          let raw = await response.text();

          let needsRefresh = response.status === 401;
          if (
            !needsRefresh &&
            raw &&
            (!contentType ||
              contentType.toLowerCase().includes("json") ||
              raw.trimStart().startsWith("{"))
          ) {
            try {
              const j = JSON.parse(raw);
              if (j && j.success === false) {
                const code = String(j.data?.code || j.code || "").toLowerCase();
                const details = String(
                  j.data?.details || j.details || j.message || "",
                ).toLowerCase();
                needsRefresh =
                  code === "unauthorized" ||
                  code === "unauthenticated" ||
                  details.includes("token has expired") ||
                  details.includes("session has expired") ||
                  details.includes("please log in again") ||
                  details.includes("please sign in again") ||
                  details.includes("401");
              }
            } catch {}
          }

          // Qwen often returns HTTP 200 with {"success":false,"data":{"code":"unauthorized"}}
          // as well as HTTP 401. Attempt an in-page refresh before returning to Node.
          if (needsRefresh) {
            try {
              const rTok = localStorage.getItem("refresh_token");
              if (rTok) {
                const refreshRes = await fetch("https://auth.qwen.ai/api/v2/auths/refresh", {
                  method: "GET",
                  credentials: "include",
                  headers: {
                    accept: "application/json, text/plain, */*",
                    source: "web",
                    version,
                    "x-request-origin": "https://chat.qwen.ai",
                    timezone: tz,
                    authorization: `Bearer ${rTok}`,
                  },
                  signal: AbortSignal.timeout(5000),
                });
                const refreshJson: any = await refreshRes.json().catch(() => null);
                const freshTok = refreshJson?.data?.access_token || refreshJson?.data?.token;
                const nextRTok = refreshJson?.data?.refresh_token;
                if (refreshJson?.success === true && freshTok) {
                  localStorage.setItem("token", freshTok);
                  localStorage.setItem("access_token", freshTok);
                  if (nextRTok) localStorage.setItem("refresh_token", nextRTok);
                  document.cookie = `token=${encodeURIComponent(freshTok)}; path=/; domain=.qwen.ai; max-age=31536000`;
                  for (const k of Object.keys(headers)) {
                    if (k.toLowerCase() === "authorization") {
                      headers[k] = `Bearer ${freshTok}`;
                    }
                  }
                  response = await fetch(url, {
                    method,
                    credentials: "include",
                    headers,
                    body,
                    signal: controller.signal,
                    ...(referrer ? { referrer } : {}),
                  });
                  contentType = response.headers.get("content-type") || "";
                  raw = await response.text();
                }
              }
            } catch {}
          }

          return {
            status: response.status,
            contentType,
            raw,
          };
        } finally {
          clearTimeout(timeoutId);
        }
      },
      {
        url,
        method,
        headers: browserHeaders,
        body,
        referrer: options.referrer,
        timeoutMs: options.timeoutMs ?? Math.min(config.timeouts.page, 20_000),
        tz: formatAsciiTimezone(),
        version: getQwenWebVersion(),
      },
    );
  const recoverOnTimeout = !options.noMutexRecovery;
  // Settings and personalization requests run as same-origin in-browser fetch
  // with appropriate Referer, keeping the page on the stable chat UI without
  // expensive page.goto navigations that can time out under load.
  let response = await withQwenBrowserPage<BrowserTextResponse>(
    accountId,
    evaluateRequest,
    undefined,
    options.timeoutMs,
    recoverOnTimeout,
  );

  // If evaluateRequest still received 401 or JSON unauthorized (e.g. refresh_token
  // was only in SQLite/cookies), refresh via Node and update browserHeaders before retrying.
  if (isBrowserUnauthorizedPayload(response.status, response.contentType, response.raw) && accountId) {
    try {
      const { refreshAccountToken } = await import("./playwright.ts");
      const refreshed = await refreshAccountToken(accountId);
      if (refreshed.success) {
        updateBrowserAuthHeader(refreshed.token);
        response = await withQwenBrowserPage<BrowserTextResponse>(
          accountId,
          evaluateRequest,
          undefined,
          options.timeoutMs,
          recoverOnTimeout,
        );
      }
    } catch {}
  }

  return new Response(response.raw, {
    status: response.status,
    headers: response.contentType
      ? { "content-type": response.contentType }
      : undefined,
  });
}

/**
 * Direct Node fetch of Qwen settings/user APIs using the captured (now
 * anti-hardcoded) headers. This is exactly what the real web client does — a
 * plain fetch against `/api/v2/users/user/settings` on the same origin — and
 * it avoids the flaky `page.evaluate` + settings-page navigation that hung
 * the personalization sync (the 30s sync timeout / "stuck page operation").
 *
 * Returns null (instead of throwing) when the direct path should not be used:
 * the account's circuit breaker is open, a WAF block is detected, or the
 * request errors — in all cases the caller falls back to the browser path.
 */
export async function requestQwenSettingsDirectFetch(
  accountId: string | undefined,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  payload?: Record<string, unknown>,
): Promise<{ status: number; raw: string; json: any } | null> {
  const cacheKey = accountId || "global";
  if (directSettingsFetchBlocked.has(cacheKey)) {
    return null;
  }

  const url = qwenUrl(path);
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    DIRECT_SETTINGS_FETCH_TIMEOUT_MS,
  );
  try {
    const response = await fetch(url, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: controller.signal,
    });
    const raw = await response.text();
    const contentType =
      response.headers.get("content-type") || "application/json";

    // A WAF/baxia challenge (or proxy error page) is HTML, not the JSON the
    // settings API always returns. If we see one, treat it as a block and let
    // the browser path take over — the browser has the real fingerprint that
    // passes the WAF.
    let json: any = null;
    let okShape = false;
    if (contentType.includes("html") || !response.ok) {
      okShape = false;
    } else {
      try {
        json = JSON.parse(raw);
        okShape = json && typeof json === "object" && json.success === true;
      } catch {
        okShape = false;
      }
    }

    if (!okShape) {
      const failures = (directSettingsFetchConsecutiveFailures.get(cacheKey) ??
        0) + 1;
      if (failures >= DIRECT_SETTINGS_FETCH_BLOCK_THRESHOLD) {
        directSettingsFetchBlocked.add(cacheKey);
        logger.debug(
          "[Qwen] Direct settings fetch WAF-blocked; routing personalization through the browser",
          {
            accountId: cacheKey,
            path,
            consecutiveFailures: failures,
            contentType,
            status: response.status,
          },
        );
      } else {
        directSettingsFetchConsecutiveFailures.set(cacheKey, failures);
      }
      return null;
    }

    directSettingsFetchConsecutiveFailures.delete(cacheKey);
    logger.debug("[Qwen] Direct settings fetch succeeded", {
      accountId: cacheKey,
      path,
      status: response.status,
    });
    return { status: response.status, raw, json };
  } catch (err) {
    // Network error or the bounded timeout — fall back to the browser path.
    logger.debug("[Qwen] Direct settings fetch failed; using browser path", {
      accountId: cacheKey,
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function requestQwenPersonalizationInBrowser(
  accountId: string | undefined,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  payload?: Record<string, unknown>,
): Promise<{ status: number; raw: string; json: any }> {
  // Always route personalization through stealth browser page (user constraint: tudo via browser stealth)
  const response = await requestQwenTextInBrowser(
    accountId,
    method,
    path,
    headers,
    payload === undefined ? undefined : JSON.stringify(payload),
    {
      referrer: qwenUrl("/settings/personalization"),
      noMutexRecovery: true,
      timeoutMs: 30_000,
    },
  );
  const { raw, json } = await readJsonTextResponse(response);
  return { status: response.status, raw, json };
}

async function cancelQwenBrowserStream(
  accountId: string,
  requestId: string,
): Promise<void> {
  const state = browserStreamStates.get(requestId);
  if (state) {
    state.done = true;
    wakeBrowserStreamState(state);
  }

  try {
    await withQwenBrowserPage(accountId, async (page) => {
      // The stream may have started in the main world (CDP) or the isolated
      // world (fallback); aborters live in whichever realm started it, so abort
      // in both. Each is a no-op in the realm that never started it.
      await evaluateInMainWorld(
        page,
        `(window[${JSON.stringify(BROWSER_ABORTERS_KEY)}]?.get(${JSON.stringify(requestId)})?.abort())`,
      );
      await page.evaluate(
        ({ abortersKey, requestId }: {
          abortersKey: string;
          requestId: string;
        }) => {
          const aborters = (globalThis as unknown as Record<string, unknown>)[
            abortersKey
          ] as Map<string, AbortController> | undefined;
          aborters?.get(requestId)?.abort();
        },
        { abortersKey: BROWSER_ABORTERS_KEY, requestId },
      );
    });
  } catch {
    // The page may already be closing after an abort or timeout.
  } finally {
    browserStreamStates.delete(requestId);
  }
}

async function createQwenBrowserResponse(
  accountId: string | undefined,
  url: string,
  method: "POST",
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  referrer?: string,
  pageOperationTimeoutMs = config.timeouts.page,
): Promise<Response> {
  if (isAuthMockEnabled()) {
    return fetch(url, {
      method,
      headers,
      body,
      signal,
    });
  }

  if (!accountId) {
    throw new Error("A Qwen account is required for browser streaming");
  }
  if (signal.aborted) {
    throw new DOMException("The operation was aborted", "AbortError");
  }

  const requestId = uuidv4();
  const state: BrowserStreamState = {
    accountId,
    chunks: [],
    done: false,
    error: null,
    metadata: null,
    waiters: new Set(),
  };
  browserStreamStates.set(requestId, state);

  const browserHeaders = getBrowserFetchHeaders(headers);
  if (
    !Object.keys(browserHeaders).some(
      (name) => name.toLowerCase() === "content-type",
    )
  ) {
    browserHeaders["Content-Type"] = "application/json";
  }

  let settled = false;
  let abortListener: (() => void) | undefined;
  let cancelPromise: Promise<void> | undefined;
  let pageCleanup: (() => void) | undefined;
  const cleanup = () => {
    if (settled) return;
    settled = true;
    if (abortListener) signal.removeEventListener("abort", abortListener);
    try {
      pageCleanup?.();
    } catch {}
    browserStreamStates.delete(requestId);
  };
  const cancel = () => {
    if (!cancelPromise) {
      cancelPromise = cancelQwenBrowserStream(accountId, requestId);
    }
    cleanup();
    return cancelPromise;
  };

  abortListener = () => {
    void cancel();
  };
  signal.addEventListener("abort", abortListener, { once: true });

  const payloadMbForMetadata = Math.ceil(
    Buffer.byteLength(body, "utf8") / (1024 * 1024),
  );
  // First-byte deadline for the completion fetch: honor TIME_TO_FIRST_BYTE
  // (default 60s) with a 15s floor. A stall past this window is a dead
  // connection / WAF swallow — classified retryable by the caller.
  const metadataTimeoutMs = Math.max(
    5_000,
    Math.min(
      pageOperationTimeoutMs,
      Math.max(15_000, config.timeouts.timeToFirstByte) +
        payloadMbForMetadata * METADATA_TIMEOUT_PER_PAYLOAD_MB_MS,
    ),
  );
  let captchaWatcher: ReturnType<typeof startBaxiaCaptchaWatcher> | undefined;

  try {
    const startOperationTimeoutMs = Math.max(
      5_000,
      Math.min(config.timeouts.navigation, pageOperationTimeoutMs),
    );
    const started = await withQwenBrowserPage(
      accountId,
      async (page) => {
        await ensureBrowserStreamBinding(page);
        if (typeof (page as any).on === "function") {
          const onFrameNavigated = (frame: any) => {
            if (
              !settled &&
              typeof (page as any).mainFrame === "function" &&
              frame === (page as any).mainFrame()
            ) {
              const url =
                typeof frame.url === "function"
                  ? frame.url()
                  : String(frame.url || "");
              // Same-origin SPA routing within Qwen Web (e.g. /c/<id>, /#) keeps
              // the live DOM and MUST NOT abort the stream. Only a genuine
              // unload (auth, Baxia punish, or another origin) kills the fetch.
              if (
                url.startsWith(qwenOrigin()) &&
                !url.includes("/auth") &&
                !url.includes("/login") &&
                !url.includes("_____tmd_____") &&
                !url.includes("/punish")
              ) {
                return;
              }
              handleBrowserStreamEvent(requestId, {
                type: "error",
                message: "Qwen browser page navigated away during stream",
                errorName: "AbortError",
              });
            }
          };
          const onPageClosed = () => {
            if (!settled) {
              handleBrowserStreamEvent(requestId, {
                type: "error",
                message: "Qwen browser page closed during stream",
                errorName: "AbortError",
              });
            }
          };
          (page as any).on("framenavigated", onFrameNavigated);
          (page as any).on("close", onPageClosed);
          (page as any).on("crash", onPageClosed);
          pageCleanup = () => {
            try {
              (page as any).off?.("framenavigated", onFrameNavigated);
              (page as any).off?.("close", onPageClosed);
              (page as any).off?.("crash", onPageClosed);
            } catch {}
          };
        }
        if (config.captcha.enabled) {
          captchaWatcher = startBaxiaCaptchaWatcher(
            page,
            metadataTimeoutMs,
            {
              maxAttempts: config.captcha.maxAttempts,
              retryDelayMs: config.captcha.retryDelayMs,
              settleMs: config.captcha.settleMs,
            },
          );
        }
        const streamParams = {
          url,
          method,
          headers: browserHeaders,
          body,
          referrer,
          requestId,
          bindingName: BROWSER_STREAM_BINDING,
          abortersKey: BROWSER_ABORTERS_KEY,
          flushBytes: BROWSER_STREAM_FLUSH_BYTES,
          flushMs: BROWSER_STREAM_FLUSH_MS,
          timeoutMs: metadataTimeoutMs,
        };
        const streamExpression = `(${BROWSER_STREAM_SOURCE})(${JSON.stringify(streamParams)})`;
        // Main world first: its fetch is hooked by baxiaCommon, so the gate can
        // drop our captured pair and let AWSC mint a live banner. The isolated
        // world (page.evaluate fallback) bypasses that hook, so it only ever
        // makes sense with the captured pair attached.
        if (config.qwen.letAwscMintUa) {
          const mainWorld = await evaluateInMainWorld(page, streamExpression);
          if (mainWorld.ok && mainWorld.value === true) return true;
          logger.debug(
            `[Qwen] Main-world stream start unavailable (${mainWorld.ok ? "unexpected-result" : mainWorld.error}); falling back to isolated evaluate`,
          );
        }
        return (await page.evaluate(streamExpression)) as boolean;
      },
      undefined,
      startOperationTimeoutMs,
    );

    if (!started) {
      throw new Error("Qwen browser stream failed to start");
    }

    let captchaSolvedDuringMetadata = false;
    let metadataTimer: ReturnType<typeof setTimeout> | undefined;
    const metadataTimeoutPromise = new Promise<never>((_, reject) => {
      const fail = () =>
        reject(
          new Error(
            `Qwen browser stream timed out waiting for response headers after ${metadataTimeoutMs}ms${
              captchaSolvedDuringMetadata
                ? " (captcha solved; original request did not resume)"
                : ""
            }`,
          ),
        );
      metadataTimer = setTimeout(fail, metadataTimeoutMs);
      metadataTimer.unref?.();

      // When the watcher solves a challenge while headers have not arrived, the
      // original background fetch often remains stalled. Give it a short grace
      // window; if nothing arrives, the caller retries with fresh headers.
      if (captchaWatcher) {
        void captchaWatcher.promise
          .then((solved) => {
            if (!solved) return;
            captchaSolvedDuringMetadata = true;
            if (metadataTimer) {
              clearTimeout(metadataTimer);
              metadataTimer = setTimeout(fail, POST_CAPTCHA_METADATA_GRACE_MS);
              metadataTimer.unref?.();
            }
          })
          .catch(() => undefined);
        // Watcher exhausted its detected-failure budget with real drags/clicks
        // performed: fail fast as a typed WAF challenge so account rotation
        // applies cooldown/quarantine, instead of waiting out the metadata
        // deadline and surfacing a generic network timeout (which rotates
        // without any WAF cooldown). Never fires on no-challenge timeouts.
        void captchaWatcher.result
          .then((watcherResult) => {
            if (
              watcherResult.status !== "exhausted" ||
              watcherResult.interactions <= 0
            ) {
              return;
            }
            reject(
              new WafChallengeError(
                "Qwen anti-bot captcha challenge could not be cleared after repeated attempts; rotating account.",
              ),
            );
          })
          .catch(() => undefined);
      }
    });

    let metadata: BrowserStreamMetadata;
    try {
      metadata = await Promise.race([
        waitForBrowserStreamMetadata(
          requestId,
          metadataTimeoutMs + POST_CAPTCHA_METADATA_GRACE_MS,
        ),
        metadataTimeoutPromise,
      ]);
    } catch (error) {
      if (
        captchaSolvedDuringMetadata &&
        error instanceof Error &&
        error.message.includes("timed out waiting for response headers")
      ) {
        const retryableError = new Error(error.message);
        (retryableError as any).captchaSolvedDuringMetadata = true;
        throw retryableError;
      }
      throw error;
    } finally {
      if (metadataTimer) clearTimeout(metadataTimer);
    }

    if (signal.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }

    if (metadata.antiBot === "awsc") {
      logger.debug(
        `[Qwen] Anti-bot banner minted in-page by AWSC (account=${accountId})`,
      );
    } else if (metadata.antiBot === "captured") {
      logger.debug(
        `[Qwen] Anti-bot banner replayed from capture (account=${accountId}, reason=${metadata.antiBotReason ?? "unknown"})`,
      );
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const current = browserStreamStates.get(requestId);
        if (!current) {
          controller.close();
          return;
        }

        while (current.chunks.length === 0 && !current.done) {
          await new Promise<void>((resolve) => {
            current.waiters.add(resolve);
            if (current.chunks.length > 0 || current.done) {
              current.waiters.delete(resolve);
              resolve();
            }
          });
        }

        if (current.chunks.length > 0) {
          controller.enqueue(current.chunks.shift()!);
          return;
        }

        cleanup();
        if (current.error) {
          controller.error(current.error);
        } else {
          controller.close();
        }
      },
      cancel() {
        return cancel();
      },
    });

    return new Response(stream, {
      status: metadata.status,
      headers: metadata.contentType
        ? { "content-type": metadata.contentType }
        : undefined,
    });
  } catch (error) {
    captchaWatcher?.stop();
    await cancel().catch(() => {});
    throw error;
  } finally {
    captchaWatcher?.stop();
  }
}

const inFlightPersonalizationSyncs = new Map<string, Promise<boolean>>();

export function getInFlightPersonalizationCount(): number {
  return inFlightPersonalizationSyncs.size;
}

export async function syncQwenRequestPersonalization(
  instruction: string,
  accountId?: string,
  metadata: {
    model?: string;
    toolsCount?: number;
    sessionId?: string | null;
    promptChars?: number;
    /** Bypass memory/DB/GET caches and always POST. Used on new chat creation. */
    forceSync?: boolean;
  } = {},
): Promise<boolean> {
  const cacheKey = accountId || "global";
  const sent = textSize(instruction);
  const syncHash = sent.hash ? `${sent.hash}:${QWEN_SAFE_SETTINGS_HASH}` : null;
  const inFlightKey = `${cacheKey}:${syncHash || "empty"}`;

  const existingInFlight = inFlightPersonalizationSyncs.get(inFlightKey);
  if (existingInFlight) {
    logger.debug("[Qwen] Personalization sync already in flight, sharing promise", {
      accountId: cacheKey,
    });
    return existingInFlight;
  }

  let syncPromise!: Promise<boolean>;
  syncPromise = (async () => {
    await Promise.resolve();
    try {
      if (isAuthMockEnabled()) {
        const delay = parseInt(process.env.TEST_PERSONALIZATION_DELAY_MS || "0", 10);
        if (delay > 0) {
          await sleep(delay);
        }
        // Test hook: force the sync to report "not applied" so the fail-fast
        // contract (personalization-required suite) is exercisable in mock mode.
        if (process.env.TEST_PERSONALIZATION_SYNC_FAIL === "true") return false;
        return true;
      }
      return await syncQwenRequestPersonalizationInternal(
        instruction,
        accountId,
        metadata,
        cacheKey,
        sent,
        syncHash,
      );
    } finally {
      if (inFlightPersonalizationSyncs.get(inFlightKey) === syncPromise) {
        inFlightPersonalizationSyncs.delete(inFlightKey);
      }
    }
  })();

  inFlightPersonalizationSyncs.set(inFlightKey, syncPromise);
  return syncPromise;
}

async function syncQwenRequestPersonalizationInternal(
  instruction: string,
  accountId: string | undefined,
  metadata: {
    model?: string;
    toolsCount?: number;
    sessionId?: string | null;
    promptChars?: number;
    forceSync?: boolean;
  },
  cacheKey: string,
  sent: ReturnType<typeof textSize>,
  syncHash: string | null,
): Promise<boolean> {
  // instruction pode ser vazia para limpar personalization

  // Proactive token renewal: refresh BEFORE attempting personalization
  // to avoid 401 errors that waste time on retry
  try {
    const basic = await getBasicHeaders(accountId);
    if (isTokenExpiringSoon(basic.cookie, 5)) {
      logger.debug("[Qwen] Token expiring soon, refreshing proactively via fast refresh token", {
        accountId: cacheKey,
      });
      if (accountId) {
        const { refreshAccountToken } = await import("./playwright.ts");
        await refreshAccountToken(accountId);
      }
    }
  } catch {
    // If we can't check, let the normal flow handle it
  }

  const { headers } = await getQwenHeaders(false, accountId);
  let requestHeaders = buildCapturedQwenHeaders(headers, {
    referer: qwenUrl("/settings/personalization"),
  });
  let currentSettings: any = null;
  let payload = buildQwenSettingsUpdatePayload(currentSettings, instruction);

  const bypassCache = metadata.forceSync === true;

  // 1. Check memory cache (skipped on forceSync)
  const cachedHash = lastSyncedPersonalizationHashes.get(cacheKey);
  if (!bypassCache && syncHash && cachedHash === syncHash) {
    rememberActivePersonalization(cacheKey, instruction, metadata, "memory");
    // Personalization unchanged - no log needed
    return true;
  }

  // Diagnostic: log when the in-memory hash exists but differs, so we can
  // trace what is destabilising the personalization hash between requests.
  if (!bypassCache && syncHash && cachedHash && cachedHash !== syncHash) {
    logger.debug("[Qwen] personalization cache miss (hash changed)", {
      accountId: cacheKey,
      cachedHash,
      newHash: syncHash,
      model: metadata.model || null,
      tools: metadata.toolsCount ?? 0,
    });
  }

  // 2. Check DB cache (survives restarts) (skipped on forceSync)
  const isEmptyInstruction = instruction.trim().length === 0;

  // 2. Check DB cache (survives restarts) (skipped on forceSync)
  // For empty instructions, do not blindly trust DB cache without verifying
  // because external agents or web sessions might have altered personalization.
  if (!bypassCache && syncHash && !cachedHash && !isEmptyInstruction) {
    const dbHash = getPersonalizationHashFromDb(cacheKey);
    if (dbHash === syncHash) {
      lastSyncedPersonalizationHashes.set(cacheKey, syncHash);
      rememberActivePersonalization(cacheKey, instruction, metadata, "db");
      // Personalization unchanged (DB) - no log needed
      return true;
    }
  }
  let existing = { chars: null, bytes: null, hash: null } as ReturnType<
    typeof textSize
  >;
  // Verifica GET apenas se temos um hash válido (skipped on forceSync)
  if (!bypassCache && syncHash && !cachedHash && config.qwen.personalizationVerifyGet) {
    try {
      const { json: existingJson } =
        await requestQwenPersonalizationInBrowser(
          accountId,
          "GET",
          "/api/v2/users/user/settings",
          requestHeaders,
        );
      if (isStructuredWafChallengePayload(existingJson)) {
        throw new WafChallengeError(
          "Qwen returned a structured WAF challenge during personalization settings GET.",
        );
      }
      currentSettings = existingJson?.data ?? null;
      payload = buildQwenSettingsUpdatePayload(currentSettings, instruction);
      const existingInstruction = existingJson?.data?.personalization?.instruction;
      const existingEnabled = existingJson?.data?.personalization?.enable_for_new_chat === true;
      existing = textSize(existingInstruction);
      const existingSafeSettingsApplied =
        existingJson?.data?.ui?.largeTextAsFile === false &&
        existingJson?.data?.ui?.splitLargeChunks === false &&
        existingJson?.data?.ui?.autoTags === false &&
        existingJson?.data?.ui?.title?.auto === false &&
        existingJson?.data?.mcp_remind === false &&
        existingJson?.data?.memory?.enable_memory === false &&
        existingJson?.data?.memory?.enable_history_memory === false &&
        existingJson?.data?.tools_enabled?.web_search === false &&
        existingJson?.data?.tools_enabled?.code_interpreter === false;
      const isEmptyAndCleared =
        isEmptyInstruction &&
        (!existingInstruction || existingInstruction.trim().length === 0) &&
        !existingEnabled;
      const isContentMatched = existing.hash !== null && existing.hash === sent.hash;
      if ((isContentMatched || isEmptyAndCleared) && existingSafeSettingsApplied) {
        setPersonalizationHashInDb(cacheKey, syncHash);
        rememberActivePersonalization(
          cacheKey,
          instruction,
          metadata,
          "verified",
        );
        // Personalization unchanged (verified) - no log needed
        logger.debug("[Qwen] personalization sync skipped after GET", {
          accountId: cacheKey,
          model: metadata.model || null,
          tools: metadata.toolsCount ?? 0,
          promptChars: metadata.promptChars ?? null,
          sessionId: metadata.sessionId ?? null,
          sent,
          existing,
        });
        return true;
      }
    } catch (err) {
      if (err instanceof WafChallengeError) throw err;
      logger.debug("[Qwen] personalization pre-check failed; updating anyway", {
        accountId: cacheKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Helper: attempt the POST, returns { raw, json } or throws on non-retriable errors
  async function attemptPost(
    headers: Record<string, string>,
  ): Promise<{ raw: string; json: any }> {
    if (!currentSettings) {
      try {
        const { json: settingsJson } =
          await requestQwenPersonalizationInBrowser(
            accountId,
            "GET",
            "/api/v2/users/user/settings",
            headers,
          );
        if (isStructuredWafChallengePayload(settingsJson)) {
          throw new WafChallengeError(
            "Qwen returned a structured WAF challenge during personalization settings GET.",
          );
        }
        currentSettings = settingsJson?.data ?? null;
        payload = buildQwenSettingsUpdatePayload(currentSettings, instruction);
      } catch (err) {
        if (err instanceof WafChallengeError) throw err;
        logger.debug(
          "[Qwen] settings GET before update failed; using safe partial payload",
          {
            accountId: cacheKey,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }

    return requestQwenPersonalizationInBrowser(
      accountId,
      "POST",
      "/api/v2/users/user/settings/update",
      headers,
      payload,
    );
  }

  let raw: string;
  let json: any;

  // Layer 1: First attempt. attemptPost MUST receive the fully-built request
  // headers (Content-Type: application/json, Origin, Referer, source, ...) —
  // the raw getQwenHeaders map lacks Content-Type, and the Qwen API rejects a
  // body POSTed without it with RequestValidationError ("Field '': Input
  // should be a valid dictionary..." — the body is not parsed as a JSON object).
  ({ raw, json } = await attemptPost(requestHeaders));

  // Structured WAF denial is terminal: do not follow it with a session
  // refresh, a second POST, or account rotation.
  if (isStructuredWafChallengePayload(json)) {
    throw new WafChallengeError(
      "Qwen returned a structured WAF challenge during personalization update.",
    );
  }

  const isValidSettingsPayload =
    Boolean(json) &&
    typeof json === "object" &&
    (json.success === true || json.data?.personalization !== undefined);

  // WAF Challenge fast detection and recovery. Ignore successful/valid settings JSON
  // because Qwen echoes back `data.personalization.instruction`, which can legitimately
  // contain words like "captcha", "baxia", or "punish" from agent/project docs.
  if (!isValidSettingsPayload && looksLikeAntiBotChallengeText(raw)) {
    if (accountId) {
      try {
        const solved = await recoverBaxiaCaptcha(accountId, "personalization", {
          challengeBody: raw,
        });
        if (solved) {
          ({ raw, json } = await attemptPost(requestHeaders));
        }
      } catch {}
    }
    const stillValidSettings =
      Boolean(json) &&
      typeof json === "object" &&
      (json.success === true || json.data?.personalization !== undefined);
    if (!stillValidSettings && looksLikeAntiBotChallengeText(raw)) {
      logger.warn(`[Qwen] WAF challenge detected during personalization for ${cacheKey}; failing fast for account rotation`);
      return false;
    }
  }

  // Layer 2: On 401/Unauthorized → refresh session and retry once
  const isUnauthorized =
    json?.success === false &&
    (json?.data?.code === "Unauthorized" ||
      json?.data?.code === "unauthorized" ||
      (typeof json?.data?.details === "string" &&
        json.data.details.includes("401")));

  if (isUnauthorized) {
    console.warn(
      `[Qwen] Personalization 401 — refreshing session with re-auth and retrying | account=${cacheKey}`,
    );
    try {
      currentSettings = null;
      const { refreshAccountToken } = await import("./playwright.ts");
      if (accountId) {
        await refreshAccountToken(accountId);
      }
      const { headers: freshHeaders } = await getQwenHeaders(false, accountId);
      requestHeaders = buildCapturedQwenHeaders(freshHeaders, {
        referer: qwenUrl("/settings/personalization"),
      });
      ({ raw, json } = await attemptPost(requestHeaders));
    } catch (retryErr) {
      // Layer 3: Retry failed → non-fatal, continue without personalization
      console.warn(
        `[Qwen] Personalization retry failed, continuing without it | account=${cacheKey} | error=${(retryErr as Error).message?.substring(0, 150)}`,
      );
      return false;
    }
  }

  // Layer 3: Check final result — non-fatal on failure
  if (json?.success === false) {
    console.warn(
      `[Qwen] Personalization sync failed (non-fatal) | account=${cacheKey} | response=${raw.slice(0, 200)}`,
    );
    return false;
  }

  const returnedInstruction = json?.data?.personalization?.instruction;
  const returned = textSize(returnedInstruction);
  let stored = { chars: null, bytes: null, hash: null } as ReturnType<
    typeof textSize
  >;

  const matchReturned =
    (isEmptyInstruction && (!returnedInstruction || returned.chars === 0)) ||
    (returned.hash !== null && returned.hash === sent.hash);

  let verifyData: any = null;
  // If the update response already confirmed the exact instruction, skip the redundant GET round-trip
  if (config.qwen.personalizationVerifyGet && !matchReturned) {
    const { json: verifyJson } =
      await requestQwenPersonalizationInBrowser(
        accountId,
        "GET",
        "/api/v2/users/user/settings",
        requestHeaders,
      );
    if (isStructuredWafChallengePayload(verifyJson)) {
      throw new WafChallengeError(
        "Qwen returned a structured WAF challenge during personalization verification.",
      );
    }
    verifyData = verifyJson?.data?.personalization;
    stored = textSize(verifyData?.instruction);
  }
  const matchStored =
    stored.hash === null
      ? null
      : (isEmptyInstruction && (!verifyData?.instruction || stored.chars === 0)) ||
        stored.hash === sent.hash;
  const applied = matchReturned || matchStored === true;
  if (syncHash && applied) {
    lastSyncedPersonalizationHashes.set(cacheKey, syncHash);
    setPersonalizationHashInDb(cacheKey, syncHash);
    rememberActivePersonalization(cacheKey, instruction, metadata, "synced");
  }

  if (!applied) {
    logger.warn("[Qwen] personalization response did not confirm the requested instructions", {
      accountId: cacheKey,
      model: metadata.model || null,
      tools: metadata.toolsCount ?? 0,
      sent,
      returned,
      stored,
    });
    return false;
  }

  console.log(
    `✅ [Qwen] Personalization synced | account=${shortAccountId(cacheKey)} | model=${metadata.model || "?"} | tools=${metadata.toolsCount ?? 0} | prompt_chars=${sent.chars ?? 0}${metadata.sessionId ? ` | chat=${metadata.sessionId.substring(0, 12)}` : ""}${matchStored === null ? "" : ` | verified=${matchStored}`}`,
  );
  logger.debug("[Qwen] personalization sync details", {
    accountId: cacheKey,
    model: metadata.model || null,
    tools: metadata.toolsCount ?? 0,
    promptChars: metadata.promptChars ?? null,
    sessionId: metadata.sessionId ?? null,
    sent,
    returned,
    existing,
    stored,
    matchReturned,
    matchStored,
  });
  return true;
}

const DISABLE_TOOLS_MAX_RETRIES = 3;
const DISABLE_TOOLS_BACKOFF_MS = 2000;

export async function disableNativeTools(accountId?: string): Promise<void> {
  const cacheKey = accountId || "global";
  if (
    nativeToolsDisabled.has(cacheKey) ||
    disablingNativeToolsInProgress.has(cacheKey)
  ) {
    return;
  }
  // Defer if the account's Playwright browser is still initializing: the
  // settings POST requires the page mutex, and init legitimately holds it for
  // 20-30s (navigation + bx SDK + header capture). Attempting to acquire the
  // mutex now would time out (5s default in withQwenBrowserPage) and log a
  // spurious WARN. The startup flow calls us again after init finishes.
  if (accountId && isPlaywrightInitializing(accountId)) {
    return;
  }
  disablingNativeToolsInProgress.add(cacheKey);

  try {
    // Apply the FULL safe-settings patch (tools_enabled + ui + memory +
    // mcp_remind), not just tools_enabled: since the personalization POST
    // became personalization-only, nothing else applies ui/memory/mcp_remind,
    // and the sync's verified-cache check (existingSafeSettingsApplied)
    // requires ALL of them false. A live probe confirmed the combined
    // no-personalization payload is accepted by settings/update.
    const payload = QWEN_SAFE_SETTINGS_PATCH;

    // Use an isolated page only when the main page is actively serving a stream.
    // Startup/idle operations should not open a visible extra tab.
    if (accountId && !isAuthMockEnabled() && isAccountBusy(accountId)) {
      try {
        const result = await withAccountPage(
          accountId,
          async (page) => {
            const requestId = crypto.randomUUID();
            const response = await page.evaluate(
              async ({ payload, timeoutMs, requestId, tz }: { payload: any; timeoutMs: number; requestId: string; tz: string }) => {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
                try {
                  const resp = await fetch(
                    "https://chat.qwen.ai/api/v2/users/user/settings/update",
                    {
                      method: "POST",
                      headers: {
                        accept: "application/json, text/plain, */*",
                        "content-type": "application/json",
                        "x-request-id": requestId,
                        timezone: tz,
                        source: "web",
                      },
                      body: JSON.stringify(payload),
                      signal: controller.signal,
                    },
                  );
                  return { status: resp.status, body: await resp.text() };
                } finally {
                  clearTimeout(timeoutId);
                }
              },
              { payload, timeoutMs: Math.min(config.timeouts.http, 10_000), requestId, tz: formatAsciiTimezone() },
            );
            return response;
          },
          10_000,
          15_000,
          false,
        );
        if (result.status < 400) {
          nativeToolsDisabled.add(cacheKey);
          return;
        }
        console.warn(
          `⚠️  [Qwen] Isolated disableNativeTools returned ${result.status} for ${cacheKey}`,
        );
      } catch (error) {
        // Fall through to standard request path
        logger.debug("[Qwen] Isolated disableNativeTools failed, using standard path", {
          accountId: cacheKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Fallback: standard request path
    const { headers } = await getQwenHeaders(false, accountId);
    const requestHeaders = buildCapturedQwenHeaders(headers, {
      referer: qwenUrl("/settings/personalization"),
    });

    let lastError: string | null = null;
    for (let attempt = 1; attempt <= DISABLE_TOOLS_MAX_RETRIES; attempt++) {
      try {
        const response = await requestQwenTextInBrowser(
          accountId,
          "POST",
          "/api/v2/users/user/settings/update",
          requestHeaders,
          JSON.stringify(payload),
          {
            referrer: qwenUrl("/settings/personalization"),
          },
        );

        if (!response.ok) {
          const text = await response.text();
          lastError = `${response.status} - ${text}`;
          console.warn(
            `⚠️  [Qwen] Failed to disable native tools for ${cacheKey} (attempt ${attempt}/${DISABLE_TOOLS_MAX_RETRIES}): ${lastError}`,
          );
        } else {
          nativeToolsDisabled.add(cacheKey);
          return;
        }
      } catch (err: any) {
        lastError = err.message;
        console.warn(
          `[Qwen] Error disabling native tools for ${cacheKey} (attempt ${attempt}/${DISABLE_TOOLS_MAX_RETRIES}): ${lastError}`,
        );
      }

      if (attempt < DISABLE_TOOLS_MAX_RETRIES) {
        const backoff = DISABLE_TOOLS_BACKOFF_MS * attempt;
        console.log(
          `🔄 [Qwen] Retrying disable native tools in ${backoff}ms...`,
        );
        await new Promise((r) => setTimeout(r, backoff));
      }
    }

    console.error(
      `[Qwen] Failed to disable native tools for ${cacheKey} after ${DISABLE_TOOLS_MAX_RETRIES} attempts. Last error: ${lastError}`,
    );
  } finally {
    disablingNativeToolsInProgress.delete(cacheKey);
  }
}

function asModelRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Keep the upstream model object intact while adding stable normalized aliases.
 * The registry consumes `info.meta`, and adapters can still inspect fields Qwen
 * adds in the future without another parser change.
 */
function formatPublicQwenModel(model: Record<string, unknown>): PublicQwenModel {
  const info = asModelRecord(model.info);
  const metadata = {
    ...asModelRecord(model.metadata),
    ...asModelRecord(model.meta),
    ...asModelRecord(info.meta),
  };
  const capabilities = {
    ...asModelRecord(metadata.capabilities),
    ...asModelRecord(info.capabilities),
    ...asModelRecord(model.capabilities),
  };
  const id = typeof model.id === "string" ? model.id : "";
  const name =
    (typeof model.name === "string" && model.name) ||
    (typeof info.name === "string" && info.name) ||
    id;
  const createdValue = info.created_at ?? model.created;
  const created =
    typeof createdValue === "number" && Number.isFinite(createdValue)
      ? createdValue
      : Date.now();
  const contextWindow =
    typeof metadata.max_context_length === "number"
      ? metadata.max_context_length
      : undefined;
  const modality = Array.isArray(metadata.modality)
    ? metadata.modality.filter((value): value is string => typeof value === "string")
    : undefined;
  const chatType = Array.isArray(metadata.chat_type)
    ? metadata.chat_type.filter((value): value is string => typeof value === "string")
    : undefined;
  const isActive =
    typeof info.is_active === "boolean"
      ? info.is_active
      : typeof model.is_active === "boolean"
        ? model.is_active
        : undefined;

  return {
    ...model,
    id,
    name,
    object: "model",
    owned_by:
      (typeof model.owned_by === "string" && model.owned_by) || "qwen",
    created,
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    capabilities,
    metadata,
    info,
    meta: metadata,
    ...(modality ? { modality } : {}),
    ...(chatType ? { chat_type: chatType } : {}),
    ...(metadata.think_skip && typeof metadata.think_skip === "object"
      ? { think_skip: metadata.think_skip as Record<string, unknown> }
      : {}),
    ...(isActive !== undefined ? { is_active: isActive } : {}),
    ...(metadata.max_summary_generation_length !== undefined
      ? { max_summary_generation_length: metadata.max_summary_generation_length }
      : {}),
    ...(metadata.max_thinking_generation_length !== undefined
      ? {
          max_thinking_generation_length:
            metadata.max_thinking_generation_length,
        }
      : {}),
  };
}

export async function deleteAllQwenChats(accountId?: string): Promise<boolean> {
  if (isAuthMockEnabled()) {
    const { headers } = await getQwenHeaders(false, accountId);
    const requestHeaders = buildCapturedQwenHeaders(headers, {
      referer: qwenUrl("/settings/chats"),
    });

    const response = await requestQwenTextInBrowser(
      accountId,
      "DELETE",
      "/api/v2/chats/",
      requestHeaders,
      undefined,
      { referrer: qwenUrl("/settings/chats") },
    );

    const { raw, json: parsed } = await readJsonTextResponse(response, {
      strict: true,
    });
    if (!response.ok) {
      throw new Error(
        `Failed to delete chats from Qwen: ${response.status} ${raw.substring(0, 200)}`,
      );
    }

    const success = parsed?.success === true && parsed?.data?.status === true;
    if (!success) {
      throw new Error(
        `Qwen delete chats returned unexpected payload: ${raw.substring(0, 200)}`,
      );
    }

    clearAllSessionsForAccount(accountId || "global");
    return true;
  }

  // Live mode: fetch remote chats and delete them by ID in parallel batches
  // (Alibaba WAF rejects bare DELETE /api/v2/chats/ with 401; deleting by ID succeeds 100%).
  try {
    const { withAccountPage } = await import("./playwright.ts");
    const result = await withAccountPage(
      accountId || "global",
      async (page) => {
        return page.evaluate(async () => {
          let totalDeleted = 0;
          let pageNum = 1;
          while (true) {
            const listRes = await fetch(`/api/v2/chats/?page=${pageNum}&exclude_project=true`, {
              credentials: "include",
              headers: { accept: "application/json, text/plain, */*" },
            });
            const listJson = await listRes.json().catch(() => null);
            const items = listJson?.data || [];
            if (!Array.isArray(items) || items.length === 0) break;

            for (let i = 0; i < items.length; i += 5) {
              const batch = items.slice(i, i + 5);
              await Promise.all(
                batch.map(async (chat: any) => {
                  try {
                    await fetch(`/api/v2/chats/${chat.id}`, {
                      method: "DELETE",
                      credentials: "include",
                      headers: { accept: "application/json, text/plain, */*" },
                    });
                    totalDeleted++;
                  } catch {}
                }),
              );
            }

            if (items.length < 20) break;
          }
          return { success: true, count: totalDeleted };
        });
      },
      60_000,
      30_000,
      true,
    );

    clearAllSessionsForAccount(accountId || "global");
    return result?.success === true;
  } catch (err: any) {
    try {
      const chats = await fetchRemoteQwenChats(accountId);
      if (chats.length === 0) {
        clearAllSessionsForAccount(accountId || "global");
        return true;
      }
      for (const chat of chats) {
        await deleteSingleQwenChat(accountId, chat.id).catch(() => false);
      }
      clearAllSessionsForAccount(accountId || "global");
      return true;
    } catch {
      return false;
    }
  }
}

export interface RemoteQwenChat {
  id: string;
  title: string;
  updated_at: number | string;
  created_at: number | string;
}

/**
 * Deletes a single chat session by ID on Qwen Web.
 */
export async function deleteSingleQwenChat(
  accountId: string | undefined,
  chatId: string,
): Promise<boolean> {
  if (!chatId) return false;

  if (isAuthMockEnabled()) {
    const url = qwenUrl(`/api/v2/chats/${encodeURIComponent(chatId)}`);
    const response = await fetch(url, {
      method: "DELETE",
    });
    removeSessionByChatId(chatId);
    return response.ok;
  }

  const requestHeaders: Record<string, string> = {
    source: "web",
    version: getQwenWebVersion(),
    timezone: formatAsciiTimezone(),
    "x-request-id": crypto.randomUUID(),
    Referer: qwenUrl(`/c/${encodeURIComponent(chatId)}`),
  };

  try {
    const response = await requestQwenTextInBrowser(
      accountId,
      "DELETE",
      `/api/v2/chats/${encodeURIComponent(chatId)}`,
      requestHeaders,
      undefined,
      { referrer: qwenUrl(`/c/${encodeURIComponent(chatId)}`), noMutexRecovery: true },
    );

    const { json: parsed } = await readJsonTextResponse(response, {
      strict: false,
    });

    const success = response.ok && parsed?.success === true && parsed?.data?.status === true;
    if (success) {
      removeSessionByChatId(chatId);
    }
    return success;
  } catch (error) {
    logger.debug("[Qwen] deleteSingleQwenChat failed", {
      accountId,
      chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Fetch remote chat list from Qwen Web.
 */
export async function fetchRemoteQwenChats(
  accountId?: string,
): Promise<RemoteQwenChat[]> {
  if (isAuthMockEnabled()) {
    try {
      const response = await fetch(qwenUrl("/api/v2/chats/?page=1&exclude_project=true"));
      const json: any = await response.json().catch(() => null);
      if (json?.success && Array.isArray(json.data)) {
        return json.data;
      }
    } catch {}
    return [];
  }

  const requestHeaders: Record<string, string> = {
    version: getQwenWebVersion(),
    timezone: formatAsciiTimezone(),
    "x-request-id": crypto.randomUUID(),
    Referer: qwenUrl("/settings/chats"),
  };

  try {
    const response = await requestQwenTextInBrowser(
      accountId,
      "GET",
      "/api/v2/chats/?page=1&exclude_project=true",
      requestHeaders,
      undefined,
      { referrer: qwenUrl("/settings/chats"), noMutexRecovery: true },
    );
    if (!response.ok) return [];
    const json: any = await response.json().catch(() => null);
    if (json?.success && Array.isArray(json.data)) {
      return json.data;
    }
    return [];
  } catch {
    return [];
  }
}

const modelsInFlight = new Map<string, Promise<PublicQwenModel[]>>();

export async function fetchQwenModels(
  accountId?: string,
): Promise<PublicQwenModel[]> {
  const cacheKey = accountId || "global";
  const existing = modelsInFlight.get(cacheKey);
  if (existing) return existing;
  const promise = fetchQwenModelsInternal(accountId).finally(() => {
    if (modelsInFlight.get(cacheKey) === promise) {
      modelsInFlight.delete(cacheKey);
    }
  });
  modelsInFlight.set(cacheKey, promise);
  return promise;
}

async function fetchQwenModelsInternal(
  accountId?: string,
): Promise<PublicQwenModel[]> {
  const cacheKey = accountId || "global";
  const now = Date.now();
  const cached = modelsCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
    syncModelMetadata(
      cached.models as unknown as Array<Record<string, unknown> & { id: string }>,
      accountId,
    );
    return cached.models;
  }

  // In live mode, reuse existing models from any active cache entry if available (catalog is identical across accounts).
  if (accountId && !isAuthMockEnabled()) {
    for (const [, entry] of modelsCache.entries()) {
      if (entry && now - entry.fetchedAt < MODEL_CACHE_TTL_MS * 4 && entry.models?.length > 0) {
        syncModelMetadata(
          entry.models as unknown as Array<Record<string, unknown> & { id: string }>,
          accountId,
        );
        modelsCache.set(cacheKey, { models: entry.models, fetchedAt: entry.fetchedAt });
        return entry.models;
      }
    }
  }

  // Use an isolated page only when the main page is actively serving a stream.
  // Startup/idle operations should not open a visible extra tab.
  if (accountId && !isAuthMockEnabled() && isAccountBusy(accountId)) {
    try {
      const result = await withAccountPage(
        accountId,
        async (page) => {
          const requestId = crypto.randomUUID();
          const response = await page.evaluate(
            async ({ timeoutMs, requestId, tz, isMock }: { timeoutMs: number; requestId: string; tz: string; isMock: boolean }) => {
              const controller = new AbortController();
              const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
              try {
                const endpoint = isMock ? "/api/models" : "/api/v2/models/";
                const resp = await fetch(`https://chat.qwen.ai${endpoint}`, {
                  method: "GET",
                  headers: {
                    accept: "application/json, text/plain, */*",
                    "x-request-id": requestId,
                    timezone: tz,
                    source: "web",
                  },
                  signal: controller.signal,
                });
                return { status: resp.status, body: await resp.text() };
              } finally {
                clearTimeout(timeoutId);
              }
            },
            { timeoutMs: Math.min(config.timeouts.http, 8_000), requestId, tz: formatAsciiTimezone(), isMock: isAuthMockEnabled() },
          );
          return response;
        },
        8_000,
        8_000,
        false,
      );
      if (result.status < 400) {
        const json = JSON.parse(result.body);
        const rawList = Array.isArray(json.data)
          ? json.data
          : Array.isArray(json.data?.data)
            ? json.data.data
            : [];
        if (rawList.length > 0) {
          const models = rawList
            .filter((model: unknown) => {
              const record = asModelRecord(model);
              return typeof record.id === "string" && record.id.trim().length > 0;
            })
            .map((model: unknown) => formatPublicQwenModel(asModelRecord(model)));

          replaceModelMetadata(
            models as unknown as Array<Record<string, unknown> & { id: string }>,
            accountId,
          );
          modelsCache.set(cacheKey, { models, fetchedAt: now });
          return models;
        }
      }
    } catch (error) {
      // Fall through to standard request path
      logger.debug("[Qwen] Isolated model fetch failed, using standard path", {
        accountId: cacheKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const { cookie, userAgent, bxV, bxUa, bxUmidtoken } =
    await getBasicHeaders(accountId);

  const modelsPath = isAuthMockEnabled() ? "/api/models" : "/api/v2/models/";
  const response = await requestQwenTextInBrowser(
    accountId,
    "GET",
    modelsPath,
    buildQwenRequestHeaders({
      cookie,
      userAgent,
      bxV,
      bxUa,
      bxUmidtoken,
      extra: {
        timezone: formatAsciiTimezone(),
      },
    }),
    undefined,
    { referrer: qwenUrl("/"), timeoutMs: 10_000, noMutexRecovery: true },
  );

  if (!response.ok) {
    throw new Error(
      `Failed to fetch models from Qwen: ${response.status} ${response.statusText}`,
    );
  }

  const json = await response.json();
  const rawModels = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.data?.data)
      ? json.data.data
      : [];
  if (rawModels.length > 0) {
    // Keep only upstream/base entries here. The public `-fast` variant is
    // generated exactly once by the public models endpoint after metadata has
    // been synchronized.
    const models = rawModels
      .filter((model: unknown) => {
        const record = asModelRecord(model);
        return typeof record.id === "string" && record.id.trim().length > 0;
      })
      .map((model: unknown) => formatPublicQwenModel(asModelRecord(model)));

    replaceModelMetadata(
      models as unknown as Array<Record<string, unknown> & { id: string }>,
      accountId,
    );
    modelsCache.set(cacheKey, { models, fetchedAt: now });
    return models;
  }

  return [];
}

export interface QwenFileEntry {
  type: string;
  file: any;
  id: string;
  url: string;
  name: string;
  [key: string]: any;
}


function isQwenChatNotExistMessage(details: string): boolean {
  return (
    details.includes("is not exist") ||
    details.includes("not exist") ||
    details.includes("does not exist")
  );
}

function isQwenQuotaLimitMessage(details: string): boolean {
  const normalized = details.toLowerCase();
  return (
    normalized.includes("allocated quota exceeded") ||
    normalized.includes("quota exceeded") ||
    normalized.includes("increase your quota") ||
    normalized.includes("token-limit") ||
    normalized.includes("insufficient quota") ||
    normalized.includes("rate limit") ||
    normalized.includes("ratelimited")
  );
}

function parseQwenJsonError(
  raw: string,
  status: number,
  accountId?: string,
): Error | null {
  let errorJson: any;
  try {
    errorJson = JSON.parse(raw);
  } catch {
    return null;
  }



  const retryDelay = (attempt: number) => {
    const base = config.retry.baseDelayMs;
    const max = config.retry.maxDelayMs;
    const exp = Math.min(base * Math.pow(2, attempt - 1), max);
    const jitter = exp * 0.3 * Math.random();
    return Math.floor(exp + jitter);
  };

  // Anti-bot detection: {ret: ["FAIL_SYS_USER_VALIDATE", ...]} format
  const retArray: string[] | undefined = errorJson?.ret;
  if (Array.isArray(retArray)) {
    const retStr = retArray.join(",");
    if (
      retStr.includes("FAIL_SYS_USER_VALIDATE") ||
      retStr.includes("RGV587_ERROR")
    ) {
      const error = new RetryableQwenStreamError(
        `Qwen anti-bot: ${retStr.substring(0, 200)}`,
        0,
      );
      error.upstreamCode = "waf_challenge";
      return error;
    }
  }

  const details =
    errorJson?.data?.details ||
    errorJson?.message ||
    errorJson?.error?.message ||
    "Qwen returned an error";

  if (typeof details === "string" && isQwenChatNotExistMessage(details)) {
    const attempt = errorJson?.data?.retryCount ?? 1;
    const error = new RetryableQwenStreamError(
      `Qwen: ${details}`,
      retryDelay(attempt),
    );
    error.upstreamCode = "chat_not_exist";
    return error;
  }

  // Anti-bot detection: FAIL_SYS_USER_VALIDATE / RGV587_ERROR
  if (
    typeof details === "string" &&
    (details.includes("FAIL_SYS_USER_VALIDATE") ||
      details.includes("RGV587_ERROR") ||
      details.includes("user validate"))
  ) {
    const error = new RetryableQwenStreamError(
      `Qwen anti-bot: ${details}`,
      0,
    );
    error.upstreamCode = "waf_challenge";
    return error;
  }

  if (
    typeof details === "string" &&
    (details.toLowerCase().includes("chat is in progress") ||
      details.toLowerCase().includes("the chat is in progress"))
  ) {
    const attempt = errorJson?.data?.retryCount ?? 1;
    const error = new RetryableQwenStreamError(
      `Qwen: ${details}`,
      retryDelay(attempt),
    );
    error.upstreamCode = "chat_in_progress";
    return error;
  }

  if (errorJson?.success === false) {
    const code = errorJson.data?.code || errorJson.code || "UpstreamError";
    const detailsStr = typeof details === "string" ? details : "";
    const codeStr = String(code).toLowerCase();
    const detailsLower = detailsStr.toLowerCase();

    const isAuthExpired =
      status === 401 ||
      codeStr.includes("unauthorized") ||
      detailsLower.includes("token has expired") ||
      detailsLower.includes("log in") ||
      detailsLower.includes("login") ||
      detailsLower.includes("session") ||
      detailsLower.includes("não autorizado") ||
      detailsLower.includes("unauthorized");

    if (isAuthExpired) {
      return new QwenSessionExpiredError(
        `Session expired: ${detailsStr || codeStr}`,
        accountId || "global",
      );
    }

    const wait =
      errorJson.data?.num !== undefined
        ? ` Wait about ${errorJson.data.num} hour(s) before trying again.`
        : "";
    const message = `Qwen upstream error: ${code}: ${details}.${wait}`;

    if (
      code === "RateLimited" ||
      status === 429 ||
      (typeof details === "string" && isQwenQuotaLimitMessage(details))
    ) {
      return new UpstreamRateLimit(message);
    }

    const upstreamStatus = code === "Not_Found" ? 404 : 502;
    return new QwenUpstreamError(message, code, upstreamStatus);
  }

  if (errorJson?.error) {
    const message =
      typeof errorJson.error === "string"
        ? errorJson.error
        : errorJson.error.message || JSON.stringify(errorJson.error);
    if (isQwenQuotaLimitMessage(message)) {
      return new UpstreamRateLimit(`Qwen upstream error: ${message}`);
    }

    return new QwenUpstreamError(
      `Qwen upstream error: ${message}`,
      "UpstreamError",
      502,
    );
  }

  return null;
}

const UPSTREAM_RESPONSE_PREVIEW_BYTES = 8 * 1024;

function isHtmlResponseContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase();
  return (
    normalized.includes("text/html") ||
    normalized.includes("application/xhtml+xml")
  );
}

function isHtmlResponseBody(value: string): boolean {
  return /^\s*(?:<!doctype\s+html|<html\b)/i.test(value);
}

function isWafChallengeResponse(value: string): boolean {
  const normalized = value.toLowerCase();
  return (
    normalized.includes("aliyun_waf") ||
    normalized.includes("_____tmd_____") ||
    normalized.includes("fail_sys_user_validate") ||
    normalized.includes("rgv587_error") ||
    normalized.includes("denyfromx5") ||
    normalized.includes("captcha") ||
    normalized.includes("security verification")
  );
}

async function readResponsePreview(
  response: Response,
  maxBytes = UPSTREAM_RESPONSE_PREVIEW_BYTES,
): Promise<string> {
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytesRead = 0;

  try {
    while (bytesRead < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      const chunk = Buffer.from(value);
      const remaining = maxBytes - bytesRead;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        bytesRead += remaining;
        break;
      }
      chunks.push(chunk);
      bytesRead += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Headers for the completions POST (browser relay). Reuses
 * buildCapturedQwenHeaders (cookie, origin, referer with the chat id,
 * sec-ch-ua, version, bx-v, source) and additionally injects
 * bx-ua/bx-umidtoken when captured — the real client POSTs completions WITH
 * them (0.2.86 HAR, network/), so the relay matches the browser client.
 *
 * NOTE: a direct Node-side fetch was tried and removed — the Qwen WAF
 * fingerprints the HTTP stack beyond headers and JA3 (live probes: blocked
 * with no headers at all AND with a chrome_136 TLS profile), so completions
 * must go through the browser. The settings endpoints have no such WAF and
 * use direct Node fetch (requestQwenSettingsDirectFetch).
 */
export function buildCompletionHeaders(
  headers: Record<string, string>,
  chatSessionId: string | null | undefined,
): Record<string, string> {
  const base = buildCapturedQwenHeaders(headers, {
    chatSessionId: chatSessionId || null,
    extra: {
      "x-accel-buffering": "no",
    },
  });
  if (headers["bx-ua"]) base["bx-ua"] = headers["bx-ua"];
  if (headers["bx-umidtoken"]) base["bx-umidtoken"] = headers["bx-umidtoken"];
  return base;
}

export async function createQwenStream(
  prompt: string,
  enableThinking: boolean,
  modelId: string,
  forcedParentId?: string | null,
  accountId?: string,
  files?: QwenFileEntry[],
  options?: {
    chatSessionId?: string | null;
    forceNewChat?: boolean;
    reasoningMode?: "auto" | "thinking" | "fast";
    /** Auxiliary stream (title on its own chat): short idle cap. */
    parallelEscape?: boolean;
    /** "thread" (chat_mode:"normal") or "temp" (chat_mode:"local"). */
    chatMode?: ChatMode;
  },
  signal?: AbortSignal,
): Promise<{
  stream: ReadableStream;
  headers: Record<string, string>;
  uiSessionId: string;
  controller: AbortController;
  accountId: string;
  createdNewChat: boolean;
  tokenEstimationContext: TokenEstimationContext;
}> {
  if (signal?.aborted) {
    throw new Error("client aborted before stream creation");
  }
  // Take a stream slot for the account (up to maxStreamsPerAccount concurrent;
  // the relay multiplexes them on the page via reqId).
  const streamLockKey = accountId || "global";
  const startedAt = Date.now();
  const releaseStreamLock = await acquireAccountStreamLock(streamLockKey);
  if (logger.isLevelEnabled("info")) {
    console.log(
      `⏱️ [Qwen] Create: stream-lock | account=${accountId ?? "global"} | +${Date.now() - startedAt}ms`,
    );
  }
  let streamLockReleased = false;
  const releaseStreamLockOnce = () => {
    if (streamLockReleased) return;
    streamLockReleased = true;
    releaseStreamLock();
  };

  // A signal can fire while this attempt waited in the stream-lock queue
  // (client disconnect, same-session supersede, or the acquire deadline
  // aborting the race loser). Re-check AFTER the lock: a race-lost orphan must
  // not proceed to make a full upstream request while unobserved (it would hold
  // the lock for minutes and burn a Qwen request).
  if (signal?.aborted) {
    releaseStreamLockOnce();
    throw new Error("client aborted before stream creation");
  }

  try {
    return await createQwenStreamInternal(
      prompt,
      enableThinking,
      modelId,
      forcedParentId,
      accountId,
      files,
      options,
      signal,
      releaseStreamLockOnce,
      startedAt,
    );
  } catch (error) {
    releaseStreamLockOnce();
    throw error;
  }
}

async function createQwenStreamInternal(
  prompt: string,
  enableThinking: boolean,
  modelId: string,
  forcedParentId: string | null | undefined,
  accountId: string | undefined,
  files: QwenFileEntry[] | undefined,
  options: {
    chatSessionId?: string | null;
    forceNewChat?: boolean;
    reasoningMode?: "auto" | "thinking" | "fast";
    /** Auxiliary stream (title on its own chat): short idle cap. */
    parallelEscape?: boolean;
    /** "thread" (chat_mode:"normal") or "temp" (chat_mode:"local"). */
    chatMode?: ChatMode;
  } | undefined,
  signal: AbortSignal | undefined,
  releaseStreamLock: () => void,
  /** Wall-clock start of the acquire (used for per-phase +Xms telemetry). */
  startedAt: number,
): Promise<{
  stream: ReadableStream;
  headers: Record<string, string>;
  uiSessionId: string;
  controller: AbortController;
  accountId: string;
  createdNewChat: boolean;
  tokenEstimationContext: TokenEstimationContext;
}> {
  const ensureNotAborted = () => {
    if (signal?.aborted) {
      // Aborted by the client OR by a same-session supersede (latest-wins).
      // Typed as ClientAbortedError so the retry policy treats it as a silent
      // client abort instead of a retryable stream_aborted — a superseded
      // request must not resend full context on another account.
      throw new ClientAbortedError("client aborted before completion request");
    }
  };

  const phase = (name: string) => {
    if (logger.isLevelEnabled("info")) {
      console.log(
        `⏱️ [Qwen] Create: ${name} | account=${accountId ?? "global"} | +${Date.now() - startedAt}ms`,
      );
    }
  };

  // A new logical chat session should reuse the warmed header cache when available.
  // Proactively check if the access token is expiring soon (<3m) and refresh quietly before starting.
  let forceRefresh = options?.forceNewChat === true;
  if (!forceRefresh && accountId) {
    try {
      const basic = await getBasicHeaders(accountId);
      if (isTokenExpiringSoon(basic.cookie, 3)) {
        forceRefresh = true;
      }
    } catch {}
  }

  const captured = await getQwenHeaders(
    forceRefresh,
    accountId,
  );
  ensureNotAborted();
  phase("headers");
  const { headers, parentMessageId } = captured;
  let activeHeaders = headers;
  // The upstream always receives the real base model ID. Reasoning mode is
  // selected exclusively by feature_config, not by a synthetic model suffix.
  const model = mapClientModelToQwen(modelId);
  let createdNewChat = false;
  let chatSessionId: string | null | undefined;
  let leasedWarmChat = false;
  if (options && "chatSessionId" in options) {
    if (options.chatSessionId === null || options.chatSessionId === "") {
      const acquired = await acquireNewQwenChatSession(
        activeHeaders,
        model,
        accountId,
        options?.chatMode ?? config.qwen.chatMode,
      );
      chatSessionId = acquired.chatId;
      leasedWarmChat = acquired.leasedFromPool;
      createdNewChat = true;
      try {
        const fresh = await getQwenHeaders(false, accountId);
        activeHeaders = fresh.headers;
      } catch {}
    } else {
      chatSessionId = options.chatSessionId;
    }
  } else {
    chatSessionId = captured.chatSessionId;
    if (!chatSessionId) {
      const acquired = await acquireNewQwenChatSession(
        activeHeaders,
        model,
        accountId,
        options?.chatMode ?? config.qwen.chatMode,
      );
      chatSessionId = acquired.chatId;
      leasedWarmChat = acquired.leasedFromPool;
      createdNewChat = true;
      try {
        const fresh = await getQwenHeaders(false, accountId);
        activeHeaders = fresh.headers;
      } catch {}
    }
  }

  ensureNotAborted();
  phase("chat");

  let warmChatReleased = false;
  const releaseLeasedWarmChat = () => {
    if (!leasedWarmChat || warmChatReleased || !chatSessionId) return;
    warmChatReleased = true;
    releaseWarmChat(accountId, model, chatSessionId);
  };

  // Combined cleanup: release warm chat AND stream lock
  const releaseStreamResources = () => {
    releaseLeasedWarmChat();
    releaseStreamLock();
  };

  const wrapUpstreamStream = (
    stream: ReadableStream<Uint8Array>,
    controller: AbortController,
  ): ReadableStream<Uint8Array> => {
    if (config.timeouts.idleStreamTimeout <= 0) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      return new ReadableStream<Uint8Array>({
        start() {
          reader = stream.getReader();
        },
        async pull(streamController) {
          try {
            if (!reader) throw new Error("Stream reader was not initialized");
            const { done, value } = await reader.read();
            if (done) {
              releaseStreamResources();
              streamController.close();
              return;
            }
            streamController.enqueue(value);
          } catch (error) {
            releaseStreamResources();
            streamController.error(error);
          }
        },
        cancel(reason) {
          releaseStreamResources();
          return stream.cancel(reason);
        },
      });
    }

    // Dynamic idle timeout based on model type and payload size.
    // Thinking models legitimately pause >60s between reasoning/tool phases
    // after `response.created`, so use REASONING_MODEL_TIMEOUT (300s) as base;
    // non-thinking models keep IDLE_STREAM_TIMEOUT (60s), plus 30s per MB.
    const baseTimeoutMs = enableThinking
      ? Math.max(
          config.timeouts.idleStreamTimeout,
          config.timeouts.reasoningModelTimeout,
        )
      : config.timeouts.idleStreamTimeout;
    const dynamicIdleTimeoutMs = computeDynamicIdleTimeout({
      enableThinking,
      parallelEscape: options?.parallelEscape,
      baseTimeoutMs,
      payloadSize,
    });

    logger.debug("[Qwen] dynamic idle timeout", {
      chatId: chatSessionId || "new",
      model: modelId,
      enableThinking,
      payloadMB: payloadMB.toFixed(2),
      baseTimeout: baseTimeoutMs,
      dynamicTimeout: dynamicIdleTimeoutMs,
    });

    // Thinking models legitimately pause before first chunk (up to reasoningModelTimeout).
    // After the first chunk, the normal dynamicIdleTimeoutMs (60s+) governs chunk gaps.
    const firstChunkDeadlineMs = enableThinking
      ? Math.max(
          config.timeouts.reasoningModelTimeout,
          config.timeouts.firstChunkTimeout,
          config.timeouts.timeToFirstByte,
        )
      : Math.max(config.timeouts.firstChunkTimeout, config.timeouts.timeToFirstByte);

    return addIdleTimeoutToStream(
      stream,
      controller,
      dynamicIdleTimeoutMs,
      `Qwen stream ${chatSessionId || "unknown"}`,
      releaseStreamResources,
      releaseStreamResources,
      firstChunkDeadlineMs,
    );
  };

  const withCreatedChatMetadata = <T extends Error>(error: T): T => {
    if (createdNewChat && chatSessionId) {
      (error as any).createdNewChat = true;
      (error as any).chatSessionId = chatSessionId;
      (error as any).accountId = accountId ?? "global";
    }
    return error;
  };

  let actualParentId: string | null = parentMessageId;

  if (forcedParentId !== undefined) {
    actualParentId = forcedParentId;
    if (chatSessionId && forcedParentId === null) {
      updateSessionParent(chatSessionId, null, accountId ?? "global");
    }
  } else if (chatSessionId) {
    const storedParent = getSessionParent(chatSessionId, accountId ?? "global");
    if (storedParent !== undefined) {
      actualParentId = storedParent;
    }
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const fid = uuidv4();
  const childId = uuidv4();

  const payload: QwenPayload = {
    stream: true,
    version: "2.1",
    incremental_output: true,
    chatId: chatSessionId || null,
    parentId: actualParentId ?? "",
    chat_id: chatSessionId || null,
    chat_mode: isLocalChatMode(options?.chatMode ?? config.qwen.chatMode) ? "local" : "normal",
    model: model,
    parent_id: actualParentId,
    messages: [
      {
        id: null,
        fid: fid,
        parentId: actualParentId,
        childrenIds: [childId],
        role: "user",
        content: prompt,
        user_action: "chat",
        files: files || [],
        timestamp: timestamp,
        models: [model],
        model: "",
        chat_type: "t2t",
        feature_config: (() => {
          // Determine reasoning mode: explicit option takes precedence, otherwise derive from enableThinking
          // - reasoningMode="auto": Qwen decides (auto_thinking=true, thinking_mode="Auto")
          // - reasoningMode="thinking": force thinking ON (thinking_mode="Thinking")
          // - reasoningMode="fast": force thinking OFF (thinking_mode="Fast")
          // - No reasoningMode + enableThinking=false: legacy "fast" mode
          // - No reasoningMode + enableThinking=true: legacy "thinking" mode
          const mode = options?.reasoningMode ?? (enableThinking ? "thinking" : "fast");
          const thinkingMode = mode === "thinking" ? "Thinking" : mode === "fast" ? "Fast" : "Auto";
          const thinkingEnabled = mode !== "fast";
          return {
            thinking_enabled: thinkingEnabled,
            output_schema: "phase",
            research_mode: "normal",
            auto_thinking: mode === "auto",
            thinking_mode: thinkingMode,
            ...(thinkingEnabled ? { thinking_format: "summary" } : {}),
            auto_search: false,
          };
        })(),
        extra: {
          meta: {
            subChatType: "t2t",
          },
        },
        sub_chat_type: "t2t",
        parent_id: actualParentId,
      },
    ],
    timestamp: timestamp + 1,
  };

  // Debug-only: textSize hashes/scans the whole prompt and the preview runs a
  // full-string regex, so build the payload only when it will actually log.
  if (logger.isLevelEnabled("debug")) {
    logger.debug("[Qwen] chat payload", {
      accountId: accountId ?? "global",
      model,
      chatId: chatSessionId || "new",
      parentId: actualParentId || null,
      content: textSize(prompt),
      preview: prompt.replace(/\s+/g, " ").trim().slice(0, 160),
    });
  }

  // Dynamic timeout based on payload size
  const BASE_TIMEOUT_MS = 120000;
  const TIMEOUT_PER_MB = 30000;

  const payloadJson = JSON.stringify(payload);
  const payloadSize = Buffer.byteLength(payloadJson);
  const tokenEstimationContext: TokenEstimationContext = {
    activePersonalization: getActivePersonalizationInfo(accountId ?? "global"),
    qwenPayloadBytes: payloadSize,
    qwenPayloadPromptChars: prompt.length,
    qwenPayloadMessageCount: payload.messages.length,
  };

  if (payloadSize > MAX_PAYLOAD_SIZE) {
    throw new Error(
      `Payload too large: ${payloadSize} bytes exceeds limit of ${MAX_PAYLOAD_SIZE} bytes`,
    );
  }

  const payloadMB = payloadSize / (1024 * 1024);
  const dynamicTimeoutMs = enableThinking
    ? Math.max(
        config.timeouts.reasoningModelTimeout,
        BASE_TIMEOUT_MS + Math.ceil(payloadMB * TIMEOUT_PER_MB),
      )
    : BASE_TIMEOUT_MS + Math.ceil(payloadMB * TIMEOUT_PER_MB);
  // Keep the total generation budget separate from the browser bridge startup
  // and first-response-header deadlines. The bridge releases the account page
  // mutex immediately; this budget only bounds the request lifecycle.
  const browserStreamBudgetMs = Math.max(
    config.timeouts.page,
    Math.min(
      dynamicTimeoutMs,
      config.timeouts.totalRequestTimeout > 0
        ? config.timeouts.totalRequestTimeout
        : dynamicTimeoutMs,
    ),
  );

  const url = chatSessionId
    ? qwenUrl(`/api/v2/chat/completions?chat_id=${encodeURIComponent(chatSessionId)}`)
    : qwenUrl("/api/v2/chat/completions");

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), dynamicTimeoutMs);
  // Propagate client/supersede aborts to the upstream fetch IMMEDIATELY: the
  // internal controller is otherwise only aborted by the dynamic timeout, so a
  // superseded generation would keep running — and keep holding the chat lock
  // — until the idle timeout (180s+) instead of dying instantly.
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const fetchCompletion = async (requestHeaders: Record<string, string>): Promise<Response> => {
      return createQwenBrowserResponse(
        accountId,
        url,
        "POST",
        // The 0.2.86 HAR shows the real client POSTs completions with
        // bx-ua/bx-umidtoken + x-accel-buffering, so the relay matches it
        // instead of relying on sendBxUa.
        buildCompletionHeaders(requestHeaders, chatSessionId),
        payloadJson,
        controller.signal,
        qwenUrl(
          chatSessionId
            ? `/c/${encodeURIComponent(chatSessionId)}`
            : "/",
        ),
        browserStreamBudgetMs,
      );
    };

    let response!: Response;
    let captchaRecoveryAttempted = false;
    const retryAfterCaptchaRecovery = async (
      label: string,
      challengeBody: string,
    ): Promise<boolean> => {
      if (captchaRecoveryAttempted || !accountId) return false;
      captchaRecoveryAttempted = true;

      const solved = await recoverBaxiaCaptcha(accountId, label, {
        challengeBody,
      });
      if (!solved) return false;

      // The challenge may have rotated bx-* values or session cookies. Refresh
      // them only after the visible challenge was solved, then replay the same
      // payload on the same account.
      const refreshed = await getQwenHeaders(true, accountId);
      activeHeaders = refreshed.headers;
      if (config.captcha.retryDelayMs > 0) {
        await sleep(config.captcha.retryDelayMs);
      }
      ensureNotAborted();
      response = await fetchCompletion(activeHeaders);
      return true;
    };

    let captchaMetadataRetryAttempted = false;
    const throwFetchCompletionError = (error: unknown): never => {
      // Typed WAF challenges keep their identity so the retry policy applies
      // anti-bot handling (cooldown/quarantine + rotation), not network retry.
      if (error instanceof WafChallengeError) {
        throw withCreatedChatMetadata(error);
      }
      const errorMsg = error instanceof Error ? error.message : String(error);
      // Treat network errors (fetch failed, timeout, DNS, first-byte stall,
      // etc.) as retryable so account rotation kicks in instead of a terminal
      // 500 that forces the client to retry in a loop ("request hangs").
      if (isRetryableFetchErrorMessage(errorMsg) || error instanceof TypeError) {
        throw withCreatedChatMetadata(new QwenNetworkError(errorMsg));
      }
      throw withCreatedChatMetadata(
        error instanceof Error ? error : new Error(errorMsg),
      );
    };

    try {
      ensureNotAborted();
      phase("fetch");
      response = await fetchCompletion(activeHeaders);
    } catch (error) {
      // The challenge was solved while waiting for headers, but the original
      // background fetch did not resume. Replay the same payload on the same
      // account with fresh headers instead of failing as an unknown error.
      if (
        (error as any)?.captchaSolvedDuringMetadata &&
        accountId &&
        !captchaMetadataRetryAttempted
      ) {
        captchaMetadataRetryAttempted = true;
        logger.warn(
          "[Qwen] Completion headers timed out after captcha recovery; retrying with fresh headers",
          {
            accountId,
            chatId: chatSessionId ?? "new",
          },
        );
        const refreshed = await getQwenHeaders(true, accountId);
        activeHeaders = refreshed.headers;
        if (config.captcha.retryDelayMs > 0) {
          await sleep(config.captcha.retryDelayMs);
        }
        try {
          ensureNotAborted();
          response = await fetchCompletion(activeHeaders);
        } catch (retryError) {
          throwFetchCompletionError(retryError);
        }
      } else {
        throwFetchCompletionError(error);
      }
    }

    let responseContentType = response.headers.get("content-type") || "";
    let retriedNonSseResponse = false;

    while (true) {
      responseContentType = response.headers.get("content-type") || "";

      const isNonSseSuccessResponse =
        response.ok &&
        responseContentType.trim().length > 0 &&
        !responseContentType.includes("text/event-stream") &&
        !responseContentType.includes("application/json") &&
        Boolean(response.body);

      if (
        isHtmlResponseContentType(responseContentType) ||
        isNonSseSuccessResponse
      ) {
        const preview = await readResponsePreview(response);
        const htmlBody = isHtmlResponseBody(preview);
        const antiBotChallenge = isWafChallengeResponse(preview);

        if (
          antiBotChallenge &&
          (await retryAfterCaptchaRecovery(
            `chat ${chatSessionId ?? "new"}`,
            preview,
          ))
        ) {
          retriedNonSseResponse = true;
          continue;
        }

        if (!antiBotChallenge && !retriedNonSseResponse) {
          retriedNonSseResponse = true;
          const refreshed = await getQwenHeaders(true, accountId);
          activeHeaders = refreshed.headers;
          response = await fetchCompletion(activeHeaders);
          continue;
        }

        logger.warn(
          htmlBody || isHtmlResponseContentType(responseContentType)
            ? "[Qwen] Completion returned HTML instead of SSE"
            : "[Qwen] Completion returned a non-SSE body",
          {
            accountId: accountId ?? "global",
            chatId: chatSessionId ?? "new",
            status: response.status,
            contentType: responseContentType,
            antiBotChallenge,
            previewBytes: Buffer.byteLength(preview, "utf8"),
          },
        );
        throw withCreatedChatMetadata(
          new QwenUpstreamError(
            antiBotChallenge
              ? "Qwen returned an anti-bot challenge instead of an SSE response."
              : "Qwen returned an HTML response instead of an SSE response.",
            antiBotChallenge
              ? "waf_challenge"
              : htmlBody || isHtmlResponseContentType(responseContentType)
                ? "non_sse_html_response"
                : "non_sse_response",
            502,
          ),
        );
      }

      if (
        response.status === 200 &&
        !responseContentType.includes("text/event-stream") &&
        (!response.body || response.headers.get("content-length") === "0")
      ) {
        if (!retriedNonSseResponse) {
          logger.warn(
            "[Qwen] Completion returned an empty non-stream 200 response; retrying with fresh headers.",
            {
              accountId: accountId ?? "global",
              chatId: chatSessionId ?? "new",
              contentType: responseContentType || null,
            },
          );
          retriedNonSseResponse = true;
          const refreshed = await getQwenHeaders(true, accountId);
          activeHeaders = refreshed.headers;
          response = await fetchCompletion(activeHeaders);
          continue;
        }
        break;
      }

      if (response.ok && responseContentType.includes("application/json")) {
        const errText = await response.text().catch(() => "");

        const htmlResponse = isHtmlResponseBody(errText);
        const antiBotChallenge = isWafChallengeResponse(errText);
        if (antiBotChallenge || htmlResponse) {
          if (
            antiBotChallenge &&
            (await retryAfterCaptchaRecovery(
              `chat ${chatSessionId ?? "new"}`,
              errText,
            ))
          ) {
            retriedNonSseResponse = true;
            continue;
          }

          if (!antiBotChallenge && !retriedNonSseResponse) {
            retriedNonSseResponse = true;
            const refreshed = await getQwenHeaders(true, accountId);
            activeHeaders = refreshed.headers;
            response = await fetchCompletion(activeHeaders);
            continue;
          }

          logger.debug(
            "[Qwen] Completion returned an HTML or anti-bot challenge body instead of SSE.",
            {
              accountId: accountId ?? "global",
              chatId: chatSessionId ?? "new",
              antiBotChallenge,
              previewBytes: Buffer.byteLength(errText, "utf8"),
            },
          );
          throw withCreatedChatMetadata(
            new QwenUpstreamError(
              antiBotChallenge
                ? "Qwen returned an anti-bot challenge instead of an SSE response."
                : "Qwen returned an HTML response instead of an SSE response.",
              antiBotChallenge ? "waf_challenge" : "non_sse_html_response",
              502,
            ),
          );
        }

        const parsedJsonErr = parseQwenJsonError(errText, response.status, accountId);
        if (
          parsedJsonErr instanceof QwenSessionExpiredError &&
          accountId &&
          !retriedNonSseResponse
        ) {
          retriedNonSseResponse = true;
          logger.warn(
            "[Qwen] Token expired on completion fetch (200 JSON); refreshing session and retrying",
            { accountId, chatId: chatSessionId ?? "new" },
          );
          const { refreshAccountToken } = await import("./playwright.ts");
          const refreshed = await refreshAccountToken(accountId);
          if (refreshed.success) {
            const fresh = await getQwenHeaders(false, accountId);
            activeHeaders = fresh.headers;
            response = await fetchCompletion(activeHeaders);
            continue;
          }
        }

        throw withCreatedChatMetadata(
          parsedJsonErr ??
            new QwenUpstreamError(
              `Qwen returned non-stream JSON response: ${errText.substring(0, 300)}`,
              "NonStreamJsonResponse",
              502,
            ),
        );
      }

      break;
    }

    phase("metadata");

    if (logger.isLevelEnabled("info")) {
      // What the upstream actually received: new vs reused chat, warm-pool
      // lease, payload weight, parent chain. The 📤 line shows the client view;
      // this is the upstream-facing counterpart.
      console.log(
        `⏱️ [Qwen] Create: ready | account=${accountId ?? "global"} | chat=${(chatSessionId ?? "new").substring(0, 12)} | ${createdNewChat ? "new-chat" : "reuse"}${leasedWarmChat ? " | warm-pool" : ""} | payload=${payloadSize}B | parent=${actualParentId ? actualParentId.substring(0, 8) : "none"} | +${Date.now() - startedAt}ms`,
      );
    }

    if (!response.ok || !response.body) {
      const contentType = response.headers.get("content-type") || "";
      const errText = contentType.includes("application/json")
        ? await response.text().catch(() => "")
        : await readResponsePreview(response);
      const antiBotChallenge = isWafChallengeResponse(errText);

      if (
        antiBotChallenge &&
        (await retryAfterCaptchaRecovery(
          `chat ${chatSessionId ?? "new"}`,
          errText,
        ))
      ) {
        const recoveredContentType = response.headers.get("content-type") || "";
        if (
          response.ok &&
          response.body &&
          recoveredContentType.includes("text/event-stream")
        ) {
          return {
            stream: wrapUpstreamStream(response.body, controller),
            headers: activeHeaders,
            uiSessionId: chatSessionId || "",
            controller,
            accountId: accountId ?? "global",
            createdNewChat,
            tokenEstimationContext,
          };
        }
      }

      // Handle 502/503/504 as retryable upstream unavailability
      if (
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504
      ) {
        throw withCreatedChatMetadata(
          new QwenUpstreamUnavailableError(
            `Qwen upstream unavailable: ${response.status} ${response.statusText}`,
            response.status,
          ),
        );
      }

      if (contentType.includes("application/json")) {
        try {
          const parsedError = parseQwenJsonError(
            errText,
            response.status,
            accountId,
          );
          if (
            parsedError instanceof QwenSessionExpiredError &&
            accountId &&
            !retriedNonSseResponse
          ) {
            retriedNonSseResponse = true;
            logger.warn(
              "[Qwen] Token expired on completion fetch (!response.ok); refreshing session and retrying",
              { accountId, chatId: chatSessionId ?? "new", status: response.status },
            );
            const { refreshAccountToken } = await import("./playwright.ts");
            const refreshed = await refreshAccountToken(accountId);
            if (refreshed.success) {
              const fresh = await getQwenHeaders(false, accountId);
              activeHeaders = fresh.headers;
              response = await fetchCompletion(activeHeaders);
              if (response.ok && response.body) {
                return {
                  stream: wrapUpstreamStream(response.body, controller),
                  headers: activeHeaders,
                  uiSessionId: chatSessionId || "",
                  controller,
                  accountId: accountId ?? "global",
                  createdNewChat,
                  tokenEstimationContext,
                };
              }
            }
          }
          if (parsedError) {
            throw withCreatedChatMetadata(parsedError);
          }
        } catch (parseOrRetryError) {
          if (
            parseOrRetryError instanceof RetryableQwenStreamError ||
            parseOrRetryError instanceof QwenUpstreamError ||
            parseOrRetryError instanceof QwenSessionExpiredError
          ) {
            throw withCreatedChatMetadata(parseOrRetryError);
          }
          logger.warn("Unexpected error during stream error parsing", {
            error: parseOrRetryError,
          });
        }
      }
      throw withCreatedChatMetadata(
        new QwenUpstreamError(
          `Qwen completion request failed: ${response.status} ${response.statusText}`,
          isWafChallengeResponse(errText)
            ? "waf_challenge"
            : "completion_http_error",
          502,
        ),
      );
    }

    return {
      stream: wrapUpstreamStream(response.body, controller),
      headers: activeHeaders,
      uiSessionId: chatSessionId || "",
      controller,
      accountId: accountId ?? "global",
      createdNewChat,
      tokenEstimationContext,
    };
  } catch (error) {
    releaseStreamResources();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onExternalAbort);
    clearTimeout(timeoutId);
  }
}
