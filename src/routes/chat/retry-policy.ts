/*
 * Generic upstream retry / account-switch policy.
 *
 * Default: retry + prefer another account for unknown/upstream failures.
 * Stop only for a small denylist of terminal local errors.
 */

import { config } from "../../core/config.ts";
import { computeQuotaCooldownMs } from "../../core/account-manager.ts";
import { logger } from "../../core/logger.ts";
import {
  PersonalizationSyncError,
  QwenNetworkError,
  QwenUpstreamError,
  QwenUpstreamUnavailableError,
  RetryableQwenStreamError,
} from "../../services/qwen.ts";
import {
  AuthError,
  ClientAbortedError,
  NotFoundError,
  ValidationError,
} from "../../core/errors.ts";
import { isAbortError } from "./helpers.ts";
import { isOverloadMessage, OVERLOAD_COOLDOWN_MS } from "../../utils/overload-detector.ts";
import { isQuotaLimitMessage } from "../../utils/quota-detector.ts";

export type RetryAction = {
  /** Outer/create-stream layer should retry this failure */
  retryable: boolean;
  /** Prefer switching to another account when available */
  switchAccount: boolean;
  /** Force a new Qwen chat on retry */
  forceNewChat: boolean;
  /** Resend full conversation context (not just delta) */
  retryWithFullPrompt: boolean;
  /** Drop attached files on retry (for invalid_input caused by bad attachments) */
  dropFiles?: boolean;
  /** Suggested delay before next attempt */
  retryAfterMs: number;
  /** Optional short cooldown for the failing account */
  accountCooldownMs?: number;
  /** Cooldown reason label */
  accountCooldownReason?: string;
  /** Why this action was chosen (logging/debug) */
  reason: string;
};

export type RetryableStreamError = RetryableQwenStreamError & {
  upstreamCode?: string;
  forceNewChat?: boolean;
  retryWithFullPrompt?: boolean;
  switchAccount?: boolean;
  dropFiles?: boolean;
  accountCooldownMs?: number;
  accountCooldownReason?: string;
  reason?: string;
};

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message || "";
  return String(err ?? "");
}

function errCode(err: unknown): string {
  const anyErr = err as { upstreamCode?: unknown; code?: unknown };
  if (typeof anyErr?.upstreamCode === "string" && anyErr.upstreamCode) {
    return anyErr.upstreamCode;
  }
  if (typeof anyErr?.code === "string" && anyErr.code) {
    return anyErr.code;
  }
  return "";
}

function statusOf(err: unknown): number | undefined {
  const anyErr = err as { upstreamStatus?: unknown; statusCode?: unknown };
  if (typeof anyErr?.upstreamStatus === "number") return anyErr.upstreamStatus;
  if (typeof anyErr?.statusCode === "number") return anyErr.statusCode;
  return undefined;
}

/** Errors that belong to the proxy/client request itself — retrying is useless. */
export function isTerminalLocalError(err: unknown): boolean {
  if (!err) return false;

  if (
    err instanceof ValidationError ||
    err instanceof AuthError ||
    err instanceof NotFoundError
  ) {
    return true;
  }

  const status = statusOf(err);
  const code = errCode(err).toLowerCase();
  const message = errMessage(err).toLowerCase();

  // Local proxy auth / validation / not found
  if (status === 400 || status === 401 || status === 404) {
    // Exception: Qwen upstream can also return 404 for missing chat — that is retryable.
    if (
      message.includes("qwen") ||
      message.includes("upstream") ||
      code.includes("not_found") ||
      message.includes("is not exist") ||
      message.includes("does not exist")
    ) {
      return false;
    }
    return true;
  }

  if (
    code === "invalid_api_key" ||
    code === "authentication_error" ||
    message.includes("missing or invalid authorization") ||
    message.includes("invalid api key") ||
    message.includes("messages is required") ||
    message.includes("at least one user message") ||
    message.includes("no qwen accounts configured")
  ) {
    return true;
  }

  // bad_request from Qwen upstream is NOT terminal — it's a corrupted chat
  // or invalid payload that can be recovered with a new chat + full prompt.
  // Only treat as terminal when it's clearly a local proxy validation error.
  if (code === "bad_request") {
    const isQwenUpstream =
      message.includes("qwen") ||
      message.includes("upstream") ||
      message.includes("invalid input") ||
      message.includes("first message must not") ||
      message.includes("entrada ou anexo");
    if (!isQwenUpstream) {
      return true;
    }
  }

  return false;
}

export function isClientAbortError(
  err: unknown,
  clientDisconnected = false,
  requestAborted = false,
): boolean {
  if (clientDisconnected || requestAborted) return true;
  // Our own client-abort markers: the client disconnected OR a same-session
  // retry superseded this request's lease during stream creation. A superseded
  // request must die silently — the newer request owns the session, and
  // retrying the old one resends full context on another account for nothing
  // (and can queue indefinitely behind the new stream's lease).
  if (err instanceof ClientAbortedError) return true;
  if (err instanceof Error && err.message.includes("client aborted")) return true;
  // Bare AbortError mid-stream is usually idle/upstream timeout (retryable).
  return false;
}

export function isInvalidInputError(err: unknown): boolean {
  // "Invalid input the chat X is not exist" is a chat-missing error, not attachment invalid.
  if (isChatNotExistError(err)) return false;

  const code = errCode(err).toLowerCase();
  const message = errMessage(err).toLowerCase();
  return (
    code === "invalid_input" ||
    message.includes("invalid_input") ||
    message.includes("entrada ou anexo inválido") ||
    message.includes("invalid input") ||
    message.includes("invalid attachment")
  );
}

/**
 * Qwen content-safety moderation rejections (data_inspection_failed).
 * These are deterministic: the same content will be rejected on any account,
 * so retrying or switching accounts only wastes resources and time.
 */
export function isContentModerationError(err: unknown): boolean {
  const code = errCode(err).toLowerCase();
  const message = errMessage(err).toLowerCase();
  return (
    code === "data_inspection_failed" ||
    message.includes("data_inspection_failed") ||
    message.includes("conteúdo inadequado") ||
    message.includes("inappropriate content") ||
    message.includes("aviso de segurança do conteúdo") ||
    message.includes("content safety")
  );
}

/** Prefer a clean chat on the current account before paying the cost of replaying
 * the full context on another account. Callers keep their own per-request count. */
export function shouldRetryInvalidInputOnSameAccount(
  reason: string,
  alreadyRetried: boolean,
): boolean {
  return (
    (reason === "invalid_input" || reason === "corrupted_chat_history") &&
    !alreadyRetried
  );
}

/** Keep TWO retries on the current account while an upstream generation
 * settles. The tool loop fires the next turn the instant the previous one
 * completes, and the upstream chat stays "in progress" for 2-4s after the
 * terminal event — a single ~1.2s retry often loses that settle race, and
 * escalating replays the FULL context on a cold account (~12s context reopen
 * + captcha). Rotate only after the second failure. */
export function shouldRetryChatInProgressOnSameAccount(
  reason: string,
  alreadyRetriedCount: number,
): boolean {
  // Three same-chat retries: settle is usually 2-4s but was measured >6s after
  // huge turns, and the escalation alternative (full-context replay on a cold
  // account) is far more expensive than one more bounded wait.
  return reason === "chat_in_progress" && alreadyRetriedCount < 3;
}

export function isAccountInitializationError(err: unknown): boolean {
  const message = errMessage(err).toLowerCase();
  const code = errCode(err).toLowerCase();
  return (
    code === "acquire_deadline" ||
    message.includes("acquire deadline") ||
    message.includes("header capture timed out") ||
    message.includes("header capture returned incomplete anti-fraud headers") ||
    message.includes("required qwen anti-fraud headers are unavailable") ||
    message.includes("playwright not initialized for account") ||
    message.includes("playwright page unavailable") ||
    message.includes("playwright page operation timed out") ||
    message.includes("playwright re-initialization timed out")
  );
}

export function isQuotaLikeError(err: unknown): boolean {
  // Chat-not-exist / invalid attachment / explicit overload must never look like quota.
  if (isChatNotExistError(err) || isInvalidInputError(err)) return false;
  const code = errCode(err).toLowerCase();
  if (code === "server_overloaded" || code === "overload") return false;

  const message = errMessage(err).toLowerCase();

  // Note: RetryableQwenStreamError inherits OpenAI-style code "rate_limit_exceeded".
  // Never treat that local code alone as quota — require message/upstream evidence.
  return (
    code === "quota_limit" ||
    code === "ratelimited" ||
    code === "membership_limit" ||
    code === "membershiplimit" ||
    message.includes("quota_limit") ||
    message.includes("quota exceeded") ||
    message.includes("allocated quota") ||
    message.includes("token-limit") ||
    message.includes("insufficient quota") ||
    message.includes("alta demanda") ||
    message.includes("high demand") ||
    message.includes("request rate increased too quickly") ||
    message.includes("rate increased too quickly") ||
    message.includes("upper limit for today's usage") ||
    message.includes("you've reached the upper limit") ||
    message.includes("membership_limit") ||
    message.includes("membership limit") ||
    message.includes("update_member") ||
    message.includes("update member") ||
    isQuotaLimitMessage(errMessage(err)) ||
    // Accept local rate_limit code only when message also looks like quota/rate
    (code === "rate_limit_exceeded" &&
      (message.includes("quota") ||
        message.includes("rate") ||
        message.includes("limit") ||
        message.includes("membership") ||
        message.includes("demanda") ||
        message.includes("demand")))
  );
}

export function isAntiBotError(err: unknown): boolean {
  const code = errCode(err);
  const codeLower = code.toLowerCase();
  const message = errMessage(err).toLowerCase();
  // No RetryableQwenStreamError special case: its inherited code is
  // rate_limit_exceeded, so short-circuiting on it would miss typed
  // CAPTCHA-text errors that the generic checks below catch.
  return (
    code === "FAIL_SYS_USER_VALIDATE" ||
    code === "RGV587_ERROR" ||
    codeLower === "waf_challenge" ||
    message.includes("fail_sys_user_validate") ||
    message.includes("rgv587_error") ||
    message.includes("_____tmd_____") ||
    message.includes("anti-bot") ||
    message.includes("captcha") ||
    message.includes("security verification") ||
    message.includes("verify you are human") ||
    message.includes("human verification") ||
    message.includes("denyfromx5")
  );
}

function classifyQuotaCooldown(message: string): {
  accountCooldownMs?: number;
  accountCooldownReason: string;
} {
  const lower = message.toLowerCase();
  const temporary =
    lower.includes("rate increased too quickly") ||
    lower.includes("request rate increased too quickly") ||
    lower.includes("alta demanda") ||
    lower.includes("high demand") ||
    lower.includes("tente novamente mais tarde") ||
    lower.includes("try again later");

  if (temporary) {
    return {
      accountCooldownMs: 2 * 60 * 1000,
      accountCooldownReason: "RateLimitTemporary",
    };
  }

  // REAL daily quota: the Qwen resets the account at the next UTC midnight
  // (verified against 2026-08-21 production log: every proxy `until` matched
  // the next 00:00 UTC exactly). The upstream "Wait about N hour(s)" hint is
  // ONLY accurate when the error lands mid-day; near midnight it rounds UP to
  // N≈24 while the real reset is minutes away (mzgns errored 23:37, hint
  // "23h", but the account was usable 23 minutes later). Trust the daily
  // reset, never the literal hint, never a blind 24h.
  return {
    accountCooldownMs: computeQuotaCooldownMs(Date.now()),
    accountCooldownReason: "RateLimited",
  };
}

/**
 * Milliseconds until the next UTC midnight plus a small safety margin. The
 * Qwen daily quota resets at 00:00 UTC, so this is the correct "when is this
 * account usable again" for a quota exhaust — regardless of what the upstream
 * "Wait about N hour(s)" hint guessed.
 */
// Implemented in core/account-manager.ts (shared with the @[] fallback); kept
// re-exporting here for callers that already import from retry-policy.
export { computeQuotaCooldownMs } from "../../core/account-manager.ts";

export function isModelScopedQuotaError(err: unknown): boolean {
  const code = errCode(err).toLowerCase();
  const message = errMessage(err);
  const lower = message.toLowerCase();
  return (
    code === "membership_limit" ||
    code === "membershiplimit" ||
    lower.includes("update_member") ||
    lower.includes("update member") ||
    lower.includes("membership_limit") ||
    lower.includes("membership limit") ||
    isQuotaLimitMessage(message)
  );
}

export function isChatNotExistError(err: unknown): boolean {
  const message = errMessage(err).toLowerCase();
  return (
    message.includes("is not exist") ||
    message.includes("not exist") ||
    message.includes("does not exist")
  );
}

export function isChatInProgressError(err: unknown): boolean {
  return errMessage(err).toLowerCase().includes("in progress");
}

/**
 * Qwen rejects a model the account cannot serve with Not_Found: Model not found.
 * This is deterministic per request — retrying on the same (or any) account
 * with the same model can never succeed, so it must terminate instead of
 * burning retry attempts / account cooldowns and ending in a misleading 502.
 */
export function isModelNotFoundError(err: unknown): boolean {
  const code = errCode(err).toLowerCase();
  const message = errMessage(err).toLowerCase();
  return (
    (code === "not_found" &&
      message.includes("model") &&
      message.includes("not found")) ||
    message.includes("model not found")
  );
}

/**
 * Browser fetch and ReadableStream failures often arrive as plain Error
 * instances, especially when the stream is consumed outside Playwright.
 * Keep this matcher narrow so local programming errors are not retried as
 * account/network failures.
 */
export function isNetworkLikeError(err: unknown): boolean {
  if (err instanceof QwenNetworkError) return true;
  const message = errMessage(err).toLowerCase();
  return (
    message === "network error" ||
    message.includes("failed to fetch") ||
    message.includes("fetch failed") ||
    message.includes("network connection was lost") ||
    message.includes("connection reset") ||
    message.includes("connection closed") ||
    message.includes("socket hang up") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("etimedout") ||
    message.includes("stream ended before response headers") ||
    message.includes("timed out waiting for response headers")
  );
}

/**
 * Corrupted chat history: Qwen rejects because the first message in the
 * upstream chat thread is an assistant message (broken parent_id chain).
 * Recovery: force new chat + resend full prompt + switch account.
 */
export function isCorruptedChatHistoryError(err: unknown): boolean {
  const message = errMessage(err).toLowerCase();
  return (
    message.includes("first message must not") ||
    message.includes("first message must be") ||
    message.includes("must not assistant message") ||
    message.includes("must not be assistant")
  );
}

/**
 * Qwen upstream internal or server-busy errors.
 * Transient server-side failures requiring a fresh chat and account switch.
 */
export function isInternalServerError(err: unknown): boolean {
  const code = errCode(err).toLowerCase();
  const message = errMessage(err).toLowerCase();
  return (
    code === "internal_error" ||
    code === "internal_server_error" ||
    code === "server_error" ||
    code === "server_busy" ||
    code === "busy" ||
    message.includes("internal_error") ||
    message.includes("ocorreu um erro inesperado") ||
    message.includes("unexpected error") ||
    message.includes("internal server error")
  );
}

/**
 * Detects in-band plain text overload messages from Qwen.
 */
export function isOverloadError(err: unknown): boolean {
  const code = errCode(err).toLowerCase();
  if (
    code === "quota_limit" ||
    code === "ratelimited" ||
    code === "rate_limit" ||
    code === "rate_limit_exceeded" ||
    code === "membership_limit" ||
    code === "internal_error" ||
    code === "internal_server_error"
  ) {
    return false;
  }
  if (code === "server_overloaded" || code === "overload") return true;
  return !code && isOverloadMessage(errMessage(err));
}

/**
 * Build a RetryAction with sane defaults so each classification branch only
 * spells out the fields it actually changes. Defaults: retryable, no account
 * switch, same chat, delta replay, no delay. Branch ordering below is
 * load-bearing (specific recoveries must win over broad substring matches).
 */
function makeRetryAction(
  reason: string,
  overrides: Partial<Omit<RetryAction, "reason">> = {},
): RetryAction {
  return {
    retryable: true,
    switchAccount: false,
    forceNewChat: false,
    retryWithFullPrompt: false,
    retryAfterMs: 0,
    ...overrides,
    reason,
  };
}

/**
 * Generic recovery policy for create-stream + mid-stream failures.
 * Unknown upstream errors are retryable by default when enabled in config.
 */
export function classifyRetryAction(
  err: unknown,
  options?: {
    clientDisconnected?: boolean;
    requestAborted?: boolean;
    baseDelayMs?: number;
  },
): RetryAction {
  const baseDelayMs = options?.baseDelayMs ?? config.retry.baseDelayMs;
  const unknownEnabled = config.retry.onUnknownUpstream !== false;

  if (
    isClientAbortError(
      err,
      options?.clientDisconnected === true,
      options?.requestAborted === true,
    )
  ) {
    return makeRetryAction("client_abort", { retryable: false });
  }

  if (isTerminalLocalError(err)) {
    return makeRetryAction("terminal_local", { retryable: false });
  }

  // A WAF/CAPTCHA challenge is an explicit upstream access denial, not a
  // transient transport failure. Do not retry the same request or hop
  // accounts: repeated automated attempts amplify the block. Surface the
  // failure (terminal 403) so the caller can wait or use an officially
  // supported access path. Keep this before PersonalizationSyncError.
  if (isAntiBotError(err)) {
    return makeRetryAction("anti_bot", {
      retryable: false,
      switchAccount: false,
      forceNewChat: false,
      retryAfterMs: 0,
    });
  }

  // Agent instructions ride ONLY the account-level personalization. An
  // unconfirmed sync means this account cannot serve the request as-is —
  // rotate to another account (each attempt re-syncs on its own account).
  // Do NOT park the account with a 300s cooldown: rotation across accounts
  // is already guarded by triedAccounts, preventing pool collapse.
  if (err instanceof PersonalizationSyncError) {
    return makeRetryAction("personalization_sync_failed", {
      switchAccount: true,
      forceNewChat: true,
      retryAfterMs: baseDelayMs,
      accountCooldownMs: 0,
      accountCooldownReason: "PersonalizationFailed",
    });
  }

  const message = errMessage(err).toLowerCase();
  const code = errCode(err).toLowerCase();
  if (isAccountInitializationError(err)) {
    return makeRetryAction("account_initialization_failed", {
      switchAccount: true,
      retryAfterMs: Math.min(baseDelayMs, 1_000),
      accountCooldownMs: config.concurrency.initFailureCooldownMs,
      accountCooldownReason: "AuthInitFailed",
    });
  }

  if (
    code === "account_busy" ||
    message.includes("waiting for a free slot") ||
    message.includes("busy: timed out")
  ) {
    return makeRetryAction("account_busy", {
      switchAccount: true,
      retryAfterMs: Math.min(baseDelayMs, 1_000),
    });
  }

  // Upstream 401 / Unauthorized on chat creation or API requests:
  // Access token expired (15m window). Rotate without locking into a 300s cooldown
  // so the account can immediately be renewed via refresh_token.
  if (
    code === "createchatinvalidresponse" ||
    code === "createchatfailed" ||
    code === "unauthorized" ||
    message.includes("401 não autorizado") ||
    message.includes("não tem permissão para acessar") ||
    message.includes("401 unauthorized") ||
    message.includes('"code":"unauthorized"') ||
    message.includes('"code": "unauthorized"') ||
    message.includes("token has expired")
  ) {
    return makeRetryAction("account_initialization_failed", {
      switchAccount: true,
      forceNewChat: true,
      retryWithFullPrompt: true,
      retryAfterMs: Math.min(baseDelayMs, 1_000),
      accountCooldownMs: 0,
      accountCooldownReason: "AuthExpired",
    });
  }
  // Specialized recoveries first (even if wrapped as RetryableQwenStreamError)
    // Corrupted chat history must win over broad "invalid input" matches.
    // Try a fresh chat on the SAME account first — the corruption is in the
    // upstream parent chain, not the account. Only rotate if the rebuild fails.
    if (isCorruptedChatHistoryError(err)) {
      return makeRetryAction("corrupted_chat_history", {
        forceNewChat: true,
        retryWithFullPrompt: true,
      });
    }

    // Chat missing must win over broad "invalid input" substring matches.
    if (isChatNotExistError(err) || isChatInProgressError(err)) {
      const typed = err as RetryableStreamError;
      const inProgress = isChatInProgressError(err);
      // chat_in_progress: do NOT switch immediately — the account is just
      // temporarily busy (escalation happens in tryCreateStreamWithRetry after
      // repeated failures). chat_not_exist needs a new chat + full replay;
      // in_progress retries the same chat first.
      return makeRetryAction(inProgress ? "chat_in_progress" : "chat_not_exist", {
        forceNewChat: !inProgress,
        retryWithFullPrompt: !inProgress,
        retryAfterMs: inProgress
          ? (typed.retryAfterMs ?? config.retry.chatInProgressDelayMs)
          : (typed.retryAfterMs ?? 0),
      });
    }

    if (isInvalidInputError(err)) {
      const typed = err as RetryableStreamError;
      return makeRetryAction("invalid_input", {
        switchAccount: typed.switchAccount !== false,
        forceNewChat: true,
        retryWithFullPrompt: true,
        retryAfterMs: typed.retryAfterMs ?? baseDelayMs,
        dropFiles: typed.dropFiles,
      });
    }

    // Content moderation rejections are deterministic — retrying on any
    // account with the same content produces the same rejection. Fail fast
    // instead of burning through accounts, personalization syncs and captchas.
    if (isContentModerationError(err)) {
      return makeRetryAction("content_moderation", { retryable: false });
    }

    // Model not found is equally deterministic (the account cannot serve the
    // requested model). Fail fast with a clear error instead of retrying the
    // same doomed request and cooldown-marking accounts for ~5 hours.
    if (isModelNotFoundError(err)) {
      return makeRetryAction("model_not_found", { retryable: false });
    }

    if (isQuotaLikeError(err)) {
      const typed = err as RetryableStreamError;
      const quota = classifyQuotaCooldown(errMessage(err));
      const isTemporary = quota.accountCooldownReason === "RateLimitTemporary";
      // Temporary load shedding: retry same account first, only switch on
      // repeated failure. Real quota exhaustion: switch immediately.
      return makeRetryAction("quota_or_rate_limit", {
        switchAccount: isTemporary ? false : typed.switchAccount !== false,
        forceNewChat: typed.forceNewChat === true,
        retryWithFullPrompt: typed.retryWithFullPrompt === true,
        retryAfterMs: typed.retryAfterMs ?? (isTemporary ? 3_000 : baseDelayMs),
        accountCooldownMs: quota.accountCooldownMs,
        accountCooldownReason: quota.accountCooldownReason,
      });
    }

    if (isOverloadError(err)) {
      const typed = err as RetryableStreamError;
      return makeRetryAction("server_busy", {
        switchAccount: true,
        forceNewChat: true,
        retryWithFullPrompt: true,
        retryAfterMs: typed.retryAfterMs ?? 3_000,
        accountCooldownMs: OVERLOAD_COOLDOWN_MS,
        accountCooldownReason: "ServerOverloaded",
      });
    }

    if (isInternalServerError(err) && !(err instanceof QwenUpstreamError)) {
      const typed = err as RetryableStreamError;
      return makeRetryAction("upstream_internal_error", {
        switchAccount: typed.switchAccount !== false,
        forceNewChat: true,
        retryWithFullPrompt: true,
        retryAfterMs: typed.retryAfterMs ?? Math.min(baseDelayMs * 2, 3000),
      });
    }

    if (
        isNetworkLikeError(err) ||
        err instanceof QwenUpstreamUnavailableError ||
        err instanceof QwenUpstreamError ||
        isAbortError(err)
      ) {
        const typed = err as RetryableStreamError;
        return makeRetryAction(
          isNetworkLikeError(err)
            ? "network"
            : err instanceof QwenUpstreamUnavailableError
              ? "upstream_unavailable"
              : isAbortError(err)
                ? "stream_aborted"
                : "upstream_error",
          {
            switchAccount: typed.switchAccount !== false,
            forceNewChat: true,
            retryWithFullPrompt: typed.retryWithFullPrompt === true,
            retryAfterMs:
              typed.retryAfterMs ??
              (isNetworkLikeError(err)
                ? 3000
                : err instanceof QwenUpstreamUnavailableError
                  ? 2000
                  : Math.min(baseDelayMs * 2, 3000)),
          },
        );
      }

    // Preserve explicit RetryableQwenStreamError flags for remaining cases
    if (err instanceof RetryableQwenStreamError) {
      const typed = err as RetryableStreamError;
      // Default switch unless caller explicitly set switchAccount=false
      return makeRetryAction(typed.reason || "explicit_retryable", {
        switchAccount: typed.switchAccount !== false,
        forceNewChat: typed.forceNewChat === true,
        retryWithFullPrompt: typed.retryWithFullPrompt === true,
        retryAfterMs: typed.retryAfterMs ?? baseDelayMs,
        accountCooldownMs: typed.accountCooldownMs,
        accountCooldownReason: typed.accountCooldownReason,
      });
    }

  // Default for unknown failures: retry when policy enabled
  if (unknownEnabled) {
    return makeRetryAction("unknown_upstream_default_retry", {
      switchAccount: true,
      forceNewChat: true,
      retryAfterMs: baseDelayMs,
    });
  }

  return makeRetryAction("unknown_not_retryable", { retryable: false });
}

/** Build a RetryableQwenStreamError for SSE/mid-stream failures with policy flags. */
export function toRetryableStreamError(
  errCode: string,
  errDetails: string,
  options?: Partial<RetryAction>,
): RetryableStreamError {
  const policy = classifyRetryAction(
    Object.assign(new Error(`${errCode}: ${errDetails}`), {
      upstreamCode: errCode,
    }),
  );
  const merged: RetryAction = {
    ...policy,
    ...options,
    retryable: true,
    reason: options?.reason || policy.reason,
  };

  const error = new RetryableQwenStreamError(
    `Qwen retryable upstream error: ${errCode}: ${errDetails.substring(0, 200)}`,
    merged.retryAfterMs || config.retry.baseDelayMs,
  ) as RetryableStreamError;

  error.upstreamCode = errCode;
  error.forceNewChat = merged.forceNewChat;
  error.retryWithFullPrompt = merged.retryWithFullPrompt;
  error.switchAccount = merged.switchAccount;
  error.dropFiles = merged.dropFiles;
  error.accountCooldownMs = merged.accountCooldownMs;
  error.accountCooldownReason = merged.accountCooldownReason;
  error.reason = merged.reason;
  return error;
}

/** For SSE error chunks: map any upstream SSE error to throw path. */
export function throwFromSseUpstreamError(
  errCode: string,
  errDetails: string,
): never {
  const detailsLower = errDetails.toLowerCase();
  // Qwen sometimes labels the chat-state error as RateLimited. Normalize it
  // before retry/logging so it cannot be mistaken for account quota exhaustion.
  const normalizedErrCode =
    detailsLower.includes("chat is in progress") ||
    detailsLower.includes("the chat is in progress")
      ? "chat_in_progress"
      : errCode;

  // Log upstream errors. Expected retryable codes (quota, rate limit, chat
  // state) use warn level to avoid noisy stderr stack traces in production.
  const expectedCodes = new Set([
    "quota_limit",
    "rate_limit",
    "rate_limit_exceeded",
    "chat_in_progress",
    "invalid_input",
    "data_inspection_failed",
  ]);
  if (expectedCodes.has(normalizedErrCode.toLowerCase())) {
    logger.warn(
      `[Upstream] Error | ${normalizedErrCode} | ${errDetails.substring(0, 200)}`,
    );
  } else {
    console.error(
      `[Upstream] Error | ${normalizedErrCode} | ${errDetails.substring(0, 200)}`,
    );
  }

  // invalid_input keeps dedicated wording for logs/tests (not "chat is not exist")
  const isChatMissing =
    detailsLower.includes("is not exist") ||
    detailsLower.includes("does not exist") ||
    /\bnot exist\b/.test(detailsLower);
  if (
    !isChatMissing &&
    (errCode.toLowerCase() === "invalid_input" ||
      detailsLower.includes("entrada ou anexo inválido") ||
      detailsLower.includes("invalid input") ||
      detailsLower.includes("invalid attachment"))
  ) {
    logger.warn("[Upstream] invalid_input mid-stream detected", {
      code: errCode,
      detailsLength: errDetails.length,
      messageMentionsAttachment:
        detailsLower.includes("anexo") || detailsLower.includes("attachment"),
      messageMentionsFile:
        detailsLower.includes("file") || detailsLower.includes("arquivo"),
    });

    const error = new RetryableQwenStreamError(
      `Qwen retryable invalid input: ${errCode}: ${errDetails.substring(0, 200)}`,
      config.retry.baseDelayMs,
    ) as RetryableStreamError;
    error.upstreamCode = errCode;
    error.forceNewChat = true;
    error.retryWithFullPrompt = true;
    error.switchAccount = true;
    error.dropFiles = true; // Drop files on retry to isolate file-related errors
    throw error;
  }

  // Content moderation rejections are deterministic — the same content will
  // be rejected on every account. Throw as RetryableQwenStreamError so it
  // propagates through the streaming catch blocks, but classifyRetryAction
  // will mark it non-retryable.
  if (isContentModerationError({ upstreamCode: normalizedErrCode, message: errDetails })) {
    logger.warn(
      `[Upstream] Content moderation rejection (not retrying): ${normalizedErrCode}`,
    );
    const error = new RetryableQwenStreamError(
      `Qwen content moderation: ${normalizedErrCode}: ${errDetails.substring(0, 200)}`,
      0,
    ) as RetryableStreamError;
    error.upstreamCode = normalizedErrCode;
    error.switchAccount = false;
    throw error;
  }

  // A model the account cannot serve is a deterministic rejection too — never
  // transparently retrofit this doomed model request on the same/other account.
  if (isModelNotFoundError({ upstreamCode: normalizedErrCode, message: errDetails })) {
    logger.warn(
      `[Upstream] Model not available (not retrying): ${normalizedErrCode}`,
    );
    const error = new RetryableQwenStreamError(
      `Qwen model not found: ${normalizedErrCode}: ${errDetails.substring(0, 200)}`,
      0,
    ) as RetryableStreamError;
    error.upstreamCode = normalizedErrCode;
    error.switchAccount = false;
    throw error;
  }

  if (
    errDetails.includes("FAIL_SYS_USER_VALIDATE") ||
    errDetails.includes("RGV587_ERROR") ||
    errDetails.includes("user validate")
  ) {
    const error = new RetryableQwenStreamError(
      `Qwen anti-bot: ${errCode}: ${errDetails}`,
      0,
    ) as RetryableStreamError;
    error.upstreamCode = errCode;
    error.switchAccount = true;
    throw error;
  }

  throw toRetryableStreamError(normalizedErrCode, errDetails);
}
