import fs from "fs";
import path from "path";
import type { Page } from "patchright";
import { metrics } from "../core/metrics.ts";
import { config } from "../core/config.ts";
import { withAccountPage } from "./playwright.ts";
import { qwenUrl } from "./qwen-url.ts";
import {
  extractBaxiaChallengeUrl,
  logBaxiaCaptcha,
  sanitizeCaptchaErrorDetail,
  solveVisibleCaptcha,
} from "./captcha-solver.ts";

const CHALLENGE_NAVIGATION_TIMEOUT_MS = 8_000;
const CHALLENGE_PATH_MARKER = "_____tmd_____";

/**
 * A challenge that could not be solved seconds ago will not be solvable on the
 * immediate retry either. Without this window every attempt of the request
 * retry loop pays the full solver budget again, which is what turned a single
 * unsolved challenge into minutes of dead time.
 */
const FAILED_RECOVERY_BACKOFF_MS = 30_000;
const lastFailedRecoveryAt = new Map<string, number>();
const activeCaptchaRecoveries = new Set<string>();

export function isCaptchaRecoveryActive(accountId: string): boolean {
  return activeCaptchaRecoveries.has(accountId);
}

async function gotoBestEffort(page: Page, url: string): Promise<void> {
  // A WAF-blocked navigation can time out while still having rendered the
  // challenge, so a failure here must not abort the solve attempt.
  await page
    .goto(url, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(
        config.timeouts.navigation,
        CHALLENGE_NAVIGATION_TIMEOUT_MS,
      ),
    })
    .catch(() => undefined);
}

async function dumpChallengeArtifacts(page: Page, prefix: string): Promise<void> {
  try {
    const networkDir = path.resolve("network");
    if (!fs.existsSync(networkDir)) fs.mkdirSync(networkDir, { recursive: true });
    await page.screenshot({ path: path.join(networkDir, `${prefix}.png`), fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => "");
    if (html) fs.writeFileSync(path.join(networkDir, `${prefix}.html`), html, "utf8");
  } catch {}
}

/**
 * Make the challenge visible in the account page and solve it.
 *
 * Exported so the recovery sequence can be exercised without a live browser.
 */
export async function solveChallengeOnPage(
  page: Page,
  challengeUrl: string | null,
  waitForMs = config.captcha.timeoutMs,
): Promise<boolean> {
  const solverOptions = {
    maxAttempts: config.captcha.maxAttempts,
    retryDelayMs: config.captcha.retryDelayMs,
    settleMs: config.captcha.settleMs,
    sliderTimeoutMs: config.captcha.sliderTimeoutMs,
  };

  // Qwen's own Baxia SDK sometimes renders the dialog for the background
  // fetch. When it did, solve it in place: navigating away would discard the
  // challenge the SDK is waiting on.
  if (await solveVisibleCaptcha(page, { ...solverOptions, waitForMs: 0 })) {
    return true;
  }

  logBaxiaCaptcha(
    "challenge_opened",
    { source: challengeUrl ? "response_body" : "chat_reload" },
    true,
  );
  await gotoBestEffort(page, challengeUrl ?? qwenUrl("/"));
  await dumpChallengeArtifacts(page, "captcha_opened");
  if (!config.playwright.headless && typeof page.bringToFront === "function") {
    await page.bringToFront().catch(() => {});
  }

  try {
    const solved = await solveVisibleCaptcha(page, { ...solverOptions, waitForMs });
    if (!solved) {
      await dumpChallengeArtifacts(page, "captcha_failed");
    } else if (page.url().includes(CHALLENGE_PATH_MARKER)) {
      const settleDeadline = Date.now() + 600;
      while (
        Date.now() < settleDeadline &&
        page.url().includes(CHALLENGE_PATH_MARKER)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return solved;
  } finally {
    // Never leave the account page parked on the punish document: a stale
    // challenge page makes the next detection pass find itself.
    if (page.url().includes(CHALLENGE_PATH_MARKER)) {
      await gotoBestEffort(page, qwenUrl("/"));
    }
  }
}

/**
 * Run the configured first-party challenge adapter without rotating accounts.
 * The account page mutex prevents a challenge solve from racing login, header
 * capture, settings sync, or another page mutation.
 *
 * `challengeBody` is the upstream response that was identified as a challenge.
 * The completion request runs as a background fetch, so the WAF answers it with
 * a punish document that is never rendered; opening that document in the page
 * is what gives the solver a slider to drive.
 */
export function isCaptchaRecoveryInBackoff(accountId: string | undefined): boolean {
  if (!accountId) return false;
  const lastFailure = lastFailedRecoveryAt.get(accountId) ?? 0;
  return Date.now() - lastFailure < FAILED_RECOVERY_BACKOFF_MS;
}

export async function recoverBaxiaCaptcha(
  accountId: string | undefined,
  label: string,
  options: { challengeBody?: string } = {},
): Promise<boolean> {
  if (!config.captcha.enabled || !accountId) return false;

  const solver = "baxia";
  const startedAt = Date.now();

  const lastFailure = lastFailedRecoveryAt.get(accountId) ?? 0;
  if (startedAt - lastFailure < FAILED_RECOVERY_BACKOFF_MS) {
    logBaxiaCaptcha("recovery_skipped", { target: label }, true);
    return false;
  }

  metrics.increment("captcha.challenges.detected", 1, { solver });

  // Two navigations (open the challenge, return to the chat page) are part of
  // the recovery, so their budget belongs in the same total.
  const solverOperationTimeoutMs = Math.max(
    15_000,
    config.captcha.timeoutMs +
      config.captcha.maxAttempts *
        (Math.max(3_000, config.captcha.sliderTimeoutMs) +
          config.captcha.retryDelayMs +
          config.captcha.settleMs +
          4_000) +
      2 * CHALLENGE_NAVIGATION_TIMEOUT_MS,
  );

  const challengeUrl = options.challengeBody
    ? extractBaxiaChallengeUrl(options.challengeBody, config.qwen.baseUrl)
    : null;

  activeCaptchaRecoveries.add(accountId);
  try {
    const { hasActiveBrowserStreamsForAccount } = await import("./qwen.ts");
    const hasConcurrentStream = hasActiveBrowserStreamsForAccount(accountId);

    // recoverOnTimeout: false ensures that if the captcha solve times out,
    // withAccountPage does NOT destructively kill the browser context, which
    // previously caused "Target page, context or browser has been closed" mid-slider.
    const solved = await withAccountPage(
      accountId,
      async (page) => {
        // If another stream is actively running on this account's primary page,
        // NEVER navigate `page` away (which would unload its DOM and kill the stream).
        // Instead, try in-place modal solve first, or open an ephemeral tab in the
        // same BrowserContext so cookies/x5sec are solved without touching `page`.
        if (hasConcurrentStream) {
          const solverOptions = {
            maxAttempts: config.captcha.maxAttempts,
            retryDelayMs: config.captcha.retryDelayMs,
            settleMs: config.captcha.settleMs,
            sliderTimeoutMs: config.captcha.sliderTimeoutMs,
          };
          if (await solveVisibleCaptcha(page, { ...solverOptions, waitForMs: 0 })) {
            return true;
          }
          const ctx = typeof page.context === "function" ? page.context() : null;
          if (ctx && typeof ctx.newPage === "function") {
            const tempPage = await ctx.newPage();
            try {
              return await solveChallengeOnPage(tempPage, challengeUrl);
            } finally {
              await tempPage.close({ runBeforeUnload: false }).catch(() => {});
            }
          }
          return false;
        }
        return await solveChallengeOnPage(page, challengeUrl);
      },
      solverOperationTimeoutMs,
      solverOperationTimeoutMs,
      false,
    );

    metrics.histogram("captcha.solve.duration", Date.now() - startedAt, {
      solver,
    });

    if (solved) {
      lastFailedRecoveryAt.delete(accountId);
      metrics.increment("captcha.solves.succeeded", 1, { solver });
      logBaxiaCaptcha("recovery_succeeded", { target: label });
      return true;
    }

    lastFailedRecoveryAt.set(accountId, Date.now());
    metrics.increment("captcha.solves.failed", 1, { solver });
    logBaxiaCaptcha("recovery_not_solved", { target: label });
    return false;
  } catch (error) {
    lastFailedRecoveryAt.set(accountId, Date.now());
    metrics.increment("captcha.solves.failed", 1, { solver });
    const errorKind = error instanceof Error ? error.name : "UnknownError";
    const detail = sanitizeCaptchaErrorDetail(error);
    logBaxiaCaptcha("recovery_failed", {
      target: label,
      error: errorKind,
      detail,
    });
    return false;
  } finally {
    activeCaptchaRecoveries.delete(accountId);
  }
}
