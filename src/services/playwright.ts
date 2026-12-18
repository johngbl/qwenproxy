/**
 * Playwright browser automation with stealth plugin for anti-bot evasion.
 * Captures real browser headers (bx-ua, bx-umidtoken) per account.
 */

import { chromium, type Browser, type BrowserContext, type Page } from "patchright";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { spawnSync } from "child_process";
import { createRequire } from "module";

const requireLocal = createRequire(import.meta.url);

function autoInstallPlaywrightChromium(): void {
  const tryInstall = (mirror?: string): number | null => {
    const installEnv = {
      ...process.env,
      PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT:
        process.env.PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT || "120000",
      ...(mirror ? { PLAYWRIGHT_DOWNLOAD_HOST: mirror } : {}),
    };
    try {
      const patchrightEntry = requireLocal.resolve("patchright");
      const cliPath = path.join(path.dirname(patchrightEntry), "cli.js");
      if (fs.existsSync(cliPath)) {
        console.log("⏳ [Playwright] Navegador Chromium não encontrado. Instalando automaticamente...");
        const res = spawnSync(process.execPath, [cliPath, "install", "chromium"], {
          stdio: "inherit",
          env: installEnv,
        });
        return res.status;
      }
    } catch {}

    console.log("⏳ [Playwright] Navegador Chromium não encontrado. Instalando via npx...");
    const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
    const res = spawnSync(cmd, ["--yes", "patchright", "install", "chromium"], {
      stdio: "inherit",
      env: installEnv,
    });
    return res.status;
  };

  const status = tryInstall(process.env.PLAYWRIGHT_DOWNLOAD_HOST);
  if (status !== 0 && !process.env.PLAYWRIGHT_DOWNLOAD_HOST) {
    console.log("\n⚠️ [Playwright] Falha no CDN primário. Tentando espelho global de alta velocidade...");
    tryInstall("https://npmmirror.com/mirrors/playwright");
  }

  try {
    void (async () => {
      const { cleanPlaywrightBrowsers } = await import("../clean-cache.ts");
      await cleanPlaywrightBrowsers(true);
    })();
  } catch {}
}
import { loadAccounts, type QwenAccount } from "../core/accounts.ts";
// Imported here rather than injected from session-keeper.ts: account-concurrency
// only depends on config/logger, so playwright -> account-concurrency stays
// acyclic, while the reverse direction would drag the browser layer into core.
import { hasActiveAccountLease } from "../core/account-concurrency.ts";
import { config } from "../core/config.ts";
import { maskEmail, logger } from "../core/logger.ts";
import { Mutex } from "../core/mutex.ts";
import {
  markAccountHeadersReady,
  unmarkAccountHeadersReady,
  isAccountHeadersReady,
  markAccountRateLimited,
  getAccountCooldownInfo,
} from "../core/account-manager.ts";
import { getAccountsByPriority } from "../core/account-priority.ts";
import {
  clearFingerprintCache,
  getFingerprintProfile,
  updateChromeMajor,
  type FingerprintProfile,
} from "./fingerprint.ts";
import { subtlePageActivity } from "./human-behavior.ts";
import { solveVisibleCaptcha } from "./captcha-solver.ts";
import { qwenOrigin, qwenUrl } from "./qwen-url.ts";
import { setWafContextResetListener, setWafIdentityStore, WAF_DEVICE_COOKIE_PATTERN } from "../core/waf-isolation.ts";
import { getHostResolverRules } from "../core/embedded-dns.ts";
import {
  getQwenBxVersion,
  getQwenWebVersion,
  updateQwenBxVersion,
  updateQwenWebVersion,
} from "./qwen-headers.ts";
import { getAccountProfilePath, getProfilesDir } from "../core/paths.ts";
import { parseJwtExpiry, isTokenExpiringSoon } from "../utils/jwt.ts";
import { formatAsciiTimezone } from "../utils/timezone.ts";

type ContextInitHook = (context: BrowserContext) => Promise<void> | void;
const contextInitHooks: ContextInitHook[] = [];

export function onBrowserContextCreated(hook: ContextInitHook): void {
  contextInitHooks.push(hook);
}
export type BrowserType = "chromium" | "chrome" | "edge";

interface BrowserEngineConfig {
  engine: typeof chromium;
  channel?: string;
}

function resolveBrowserEngine(browserType: BrowserType): BrowserEngineConfig {
  switch (browserType) {
    case "chrome":
      return { engine: chromium, channel: "chrome" };
    case "edge":
      return { engine: chromium, channel: "msedge" };
    case "chromium":
    default:
      return { engine: chromium };
  }
}

/**
 * Chromium launch args tuned for multi-account proxy use.
 * Low-memory flags cap V8 old-space in renderer processes (fork-safe RAM fix).
 */
export function buildChromiumLaunchArgs(viewport: {
  width: number;
  height: number;
}, hostResolverRules?: string): string[] {
  const args = [
    "--disable-blink-features=AutomationControlled",
    "--disable-features=IsolateOrigins,site-per-process,TranslateUI,Translate,OptimizationHints,MediaRouter",
    "--disable-infobars",
    "--no-first-run",
    "--no-default-browser-check",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--enable-accelerated-2d-canvas",
    `--window-size=${viewport.width},${viewport.height}`,
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    "--disable-default-apps",
    "--disable-component-extensions-with-background-pages",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-gpu-shader-disk-cache",
  ];

  // Pin critical Qwen hosts to DoH-resolved IPs so a broken/slow system
  // resolver on the user's machine cannot stall page loads (see
  // core/embedded-dns.ts). Empty rules = system DNS, unchanged behaviour.
  if (hostResolverRules) {
    args.push(`--host-resolver-rules=${hostResolverRules}`);
  }

  if (config.playwright.lowMemoryFlags) {
    const heapMb = config.playwright.jsHeapMb;
    args.push(
      `--js-flags=--max-old-space-size=${heapMb}`,
      "--renderer-process-limit=2",
      "--disk-cache-size=1",
      "--media-cache-size=1",
      "--disable-hang-monitor",
      "--disable-ipc-flooding-protection",
    );
  }

  return args;
}

/**
 * Launch args with embedded-DNS host rules resolved (cached 30m, graceful
 * fallback to system DNS). Every browser launch site goes through here so
 * the rules are consistent no matter which entry point starts the browser.
 */
async function buildLaunchArgsWithDns(viewport: {
  width: number;
  height: number;
}): Promise<string[]> {
  return buildChromiumLaunchArgs(viewport, await getHostResolverRules());
}

// Per-account mutexes for browser access. maxHoldMs = 60s: a page operation
// legitimately takes a few seconds per step, but one exceeding 60s is a stuck
// browser op (closed context / WAF page swallow) and the account should return
// to the pool quickly (the 2026-08-22 log showed a lock held for 154s before
// the waiter's recovery path finally ran). The chat lock keeps its own longer
// hold budget (see acquireChatLock).
const ACCOUNT_MUTEX_MAX_HOLD_MS = 180_000;
const accountMutexes = new Map<string, Mutex>();

export function getAccountMutex(accountId: string): Mutex {
  let mutex = accountMutexes.get(accountId);
  if (!mutex) {
    mutex = new Mutex(`playwright:${accountId.substring(0, 8)}`, ACCOUNT_MUTEX_MAX_HOLD_MS);
    accountMutexes.set(accountId, mutex);
  }
  return mutex;
}

async function recoverStuckAccountMutex(
  accountId: string,
  mutex: Mutex,
  key: string,
): Promise<void> {
  // A waiter timing out means the holder may be a browser operation that no
  // longer has a live promise (the logs showed locks held for hours). Closing
  // the context makes the old operation fail; replacing the mutex lets the
  // account be initialized again instead of remaining permanently wedged.
  if (accountMutexes.get(accountId) !== mutex) return;

  const lockState = mutex.state();
  // A lock is only considered stuck if it has been held for at least PLAYWRIGHT_MUTEX_WAIT_MS (60s).
  // A waiter with a short timeout (e.g. 5s) timing out does NOT mean the lock holder is stuck!
  // Furthermore, never nuke an account while it is initializing (init: takes 20-30s),
  // capturing/refreshing headers (headers/refresh can take up to HEADERS_TIMEOUT),
  // running page operations, or while it is actively serving a stream to a user.
  const minLockTimeout = Math.max(PLAYWRIGHT_MUTEX_WAIT_MS, config.timeouts.headers);
  if (
    lockState.heldForMs < minLockTimeout ||
    lockState.heldBy.startsWith("init:") ||
    lockState.heldBy.startsWith("headers:") ||
    lockState.heldBy.startsWith("refresh:") ||
    lockState.heldBy.startsWith("profile-reset:") ||
    isAccountServingStream(accountId)
  ) {
    logger.warn(
      `[Playwright] Skipping destructive mutex recovery | account=${accountId} | heldBy=${lockState.heldBy} | heldFor=${lockState.heldForMs}ms | limit=${minLockTimeout}ms | servingStream=${isAccountServingStream(accountId)}`,
    );
    return;
  }

  console.warn(
    `[Playwright] Recovering stuck account mutex | account=${accountId} | key=${key}`,
  );
  const context = accountContexts.get(accountId);
  if (context) {
    await closePlaywrightContextBestEffort(accountId, context, { skipStorageSave: true });
  }
  cleanupPlaywrightAccountState(accountId);
  if (accountMutexes.get(accountId) === mutex) {
    accountMutexes.delete(accountId);
  }

  // A normal request can recover the browser on the next attempt. Avoid
  // recursively scheduling another reset when the reset/close path itself was
  // the operation that timed out.
  if (
    !key.startsWith("profile-reset:") &&
    !key.startsWith("close:") &&
    !key.startsWith("init:")
  ) {
    schedulePlaywrightProfileReset(accountId);
  }
}

async function acquireAccountMutex(
  accountId: string,
  key: string,
  timeoutMs = PLAYWRIGHT_MUTEX_WAIT_MS,
  recoverOnTimeout = true,
): Promise<() => void> {
  const mutex = getAccountMutex(accountId);
  try {
    return await mutex.acquire(timeoutMs, key);
  } catch (error) {
    if (
      recoverOnTimeout &&
      error instanceof Error &&
      error.message.startsWith("Mutex[playwright:") &&
      error.message.includes("acquire timeout")
    ) {
      await recoverStuckAccountMutex(accountId, mutex, key);
    }
    throw error;
  }
}

// ─── State ────────────────────────────────────────────────────────────────────

// Per-account browser contexts and pages
const accountContexts = new Map<string, BrowserContext>();
const accountPages = new Map<string, Page>();
const cachedUserAgents = new Map<string, string>();
const inFlightAccountInits = new Map<string, Promise<void>>();
let sharedBrowser: Browser | null = null;
let sharedBrowserPromise: Promise<Browser> | null = null;

export function getSharedBrowser(): Browser | null {
  return sharedBrowser;
}

export function getStorageStatePath(accountId: string): string {
  const profileDir = getAccountProfilePath(accountId);
  return path.join(profileDir, "storage_state.json");
}

export function loadStorageState(accountId: string): string | undefined {
  const p1 = getStorageStatePath(accountId);
  const p2 = path.join(path.dirname(p1), `${accountId}_state.json`);
  const chosenPath = fs.existsSync(p1) ? p1 : fs.existsSync(p2) ? p2 : undefined;
  if (!chosenPath) return undefined;
  try {
    const raw = fs.readFileSync(chosenPath, "utf8");
    const state = JSON.parse(raw);
    if (!state || typeof state !== "object" || !Array.isArray(state.cookies)) {
      return undefined;
    }
    return chosenPath;
  } catch {
    return undefined;
  }
}

export async function saveStorageState(
  context: BrowserContext,
  accountId: string,
  timeoutMs = 10_000,
): Promise<void> {
  try {
    const stateFile = getStorageStatePath(accountId);
    const dir = path.dirname(stateFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const rawPromise = context.storageState({ path: stateFile }).catch(() => {
      // Swallowed on context teardown to avoid unhandled rejection if withTimeout already fired
      return undefined as any;
    });
    await withTimeout(
      rawPromise,
      timeoutMs,
      `storageState timed out after ${timeoutMs}ms`,
    );
  } catch (error) {
    if (!isPlaywrightAlreadyClosedError(error) && process.env.DEBUG === "true") {
      console.warn(
        `[Playwright] Failed to save storage state for ${accountId}: ${getErrorMessage(error)}`,
      );
    }
  }
}

async function hasValidAuthCookie(context: BrowserContext, timeoutMs = 3_000): Promise<boolean> {
  try {
    const cookies = await withTimeout(
      context.cookies(),
      timeoutMs,
      `cookies check timed out after ${timeoutMs}ms`,
    );
    return cookies.some(
      (c) =>
        (c.name.toLowerCase().includes("token") || c.name.toLowerCase().includes("session")) &&
        (c.expires === undefined || c.expires === -1 || c.expires * 1000 > Date.now()),
    );
  } catch {
    return false;
  }
}

/**
 * Detect whether the page is authenticated.
 * Probes the authoritative /api/v1/auths/ endpoint from the page context (verified via HAR forensics)
 * and falls back to inspecting the presence of visible "Log in" / "Sign up" buttons.
 *
 * The probe is bounded: page.evaluate ignores Playwright's default timeouts, so a
 * WAF-blocked page whose in-page fetch never settles would hang the caller with no
 * error at all. A probe that cannot answer is treated as "not logged in" — the
 * caller re-authenticates or reloads, which is strictly better than burning the
 * whole header budget waiting on a frozen page.
 */
export async function isPageLoggedIn(
  page: Page,
  timeoutMs = SESSION_PROBE_NAVIGATION_TIMEOUT_MS,
): Promise<boolean> {
  if (!page) return false;
  if (typeof page.isClosed === "function" && page.isClosed()) return false;
  try {
    const url = typeof page.url === "function" ? page.url() : "";
    if (url.includes("/auth") || url.includes("/login")) return false;
    if (typeof page.evaluate !== "function") return true;

    const probe = page
      .evaluate(async () => {
        try {
          if (localStorage.getItem("qwen_token_logged_out_marker")) {
            return false;
          }

          // Reject immediately if the mounted DOM is visibly rendering Guest header controls
          // (e.g. "Log in" + "Sign up" or "Fazer login" + "Inscrever-se"), which happens
          // on Qwen Web 0.4.4 at url=/ when cookies/localStorage are missing or pre-refresh.
          if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
            let hasLoginBtn = false;
            let hasSignupBtn = false;
            const controls = document.querySelectorAll("button, a, [role='button']");
            for (const el of Array.from(controls)) {
              const txt = String((el as any).innerText || el.textContent || "")
                .trim()
                .replace(/\s+/g, " ")
                .toLowerCase();
              if (!txt || txt.length > 32) continue;
              const rects = typeof (el as any).getClientRects === "function" ? (el as any).getClientRects() : [{}];
              if (!rects || rects.length === 0) continue;
              if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
                try {
                  const style = window.getComputedStyle(el);
                  if (style && (style.display === "none" || style.visibility === "hidden")) continue;
                } catch {}
              }
              if (
                txt === "log in" ||
                txt === "login" ||
                txt === "sign in" ||
                txt === "fazer login" ||
                txt === "entrar" ||
                txt === "iniciar sesión" ||
                txt === "iniciar sesion" ||
                txt === "登录"
              ) {
                hasLoginBtn = true;
              } else if (
                txt === "sign up" ||
                txt === "signup" ||
                txt === "inscrever-se" ||
                txt === "criar conta" ||
                txt === "registrarse" ||
                txt === "regístrate" ||
                txt === "注册"
              ) {
                hasSignupBtn = true;
              }
              if (hasLoginBtn && hasSignupBtn) return false;
            }
          }

          // In Qwen Web 0.3.26+, UI login stores the JWT in localStorage("token")
          // without setting a "token=" cookie in document.cookie. Sync it so
          // same-origin probes and context.cookies() always include it.
          const lsToken = (localStorage.getItem("token") || "").trim();
          if (lsToken && !/(?:^|;\s*)token=/.test(document.cookie || "")) {
            try {
              document.cookie = `token=${encodeURIComponent(lsToken)}; path=/; domain=.qwen.ai; max-age=31536000`;
            } catch {}
          }
          const authHeaders: Record<string, string> = lsToken
            ? { Authorization: `Bearer ${lsToken}` }
            : {};

          // Qwen Web sessions may validate on same-origin /api/v1/auths/ (e.g. direct
          // signin JWT) or cross-origin https://auth.qwen.ai/api/v2/auths/ (browser SSO).
          // Probe both plus /api/v2/users/user/settings concurrently (1 RTT instead of 3).
          const [v1Settled, v2Settled, settingsSettled] = await Promise.allSettled([
            fetch("/api/v1/auths/", {
              method: "GET",
              headers: authHeaders,
              credentials: "include",
              signal: AbortSignal.timeout(4000),
            }),
            fetch("https://auth.qwen.ai/api/v2/auths/", {
              method: "GET",
              headers: authHeaders,
              credentials: "include",
              signal: AbortSignal.timeout(4000),
            }),
            fetch("/api/v2/users/user/settings", {
              method: "GET",
              headers: authHeaders,
              credentials: "include",
              signal: AbortSignal.timeout(4000),
            }),
          ]);

          let confirmedIdentity = false;
          let confirmedByV2 = false;
          for (const settled of [v1Settled, v2Settled]) {
            if (settled.status !== "fulfilled") continue;
            const res = settled.value;
            if (!res || res.status !== 200) continue;
            const json: any = await res.json().catch(() => null);
            if (!json) continue;
            if (json.success === false) continue;
            if (
              json.code &&
              json.code !== 200 &&
              json.code !== "200" &&
              json.code !== 0 &&
              json.code !== "0"
            ) {
              continue;
            }
            const user = json.data?.user || json.data || json;
            if (!user || typeof user !== "object") continue;
            if (user.is_guest === true || user.is_login === false) continue;
            const hasIdentity = Boolean(
              user.id ||
                user.user_id ||
                user.userId ||
                user.email ||
                user.name ||
                json.data?.token ||
                json.token ||
                user.token,
            );
            if (hasIdentity) {
              confirmedIdentity = true;
              if (settled === v2Settled) confirmedByV2 = true;
              break;
            }
          }
          if (!confirmedIdentity) return false;

          // Check if Alibaba revoked the session upstream via same-origin settings
          // when only legacy /api/v1/auths/ confirmed identity. After fresh v2 signin,
          // settings may transiently return Unauthorized until auths/refresh upgrades
          // the legacy signin JWT while auth.qwen.ai/api/v2/auths/ is already 200 OK.
          if (!confirmedByV2 && settingsSettled.status === "fulfilled") {
            const settingsRes = settingsSettled.value;
            if (settingsRes.status === 401 || settingsRes.status === 403) {
              return false;
            }
            const settingsJson: any = await settingsRes.json().catch(() => null);
            if (settingsJson && settingsJson.success === false) {
              const code = String(settingsJson.data?.code || settingsJson.code || "").toLowerCase();
              const details = String(settingsJson.data?.details || settingsJson.details || "").toLowerCase();
              if (
                code.includes("unauthorized") ||
                details.includes("401") ||
                details.includes("revogado") ||
                details.includes("revoked")
              ) {
                return false;
              }
            }
          }

          // If an authenticated user object is confirmed with a real user identity,
          // the session is 100% valid and verified by upstream.
          return true;
        } catch {
          return false;
        }
      })
      .catch(() => false);

    return await withTimeout(
      probe,
      Math.max(1_000, timeoutMs),
      `session probe timed out after ${timeoutMs}ms`,
    );
  } catch {
    return false;
  }
}

export async function getOrLaunchSharedBrowser(
  browserType: BrowserType = "chromium",
  headless = config.playwright.headless,
): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (sharedBrowserPromise) {
    return sharedBrowserPromise;
  }

  sharedBrowserPromise = (async () => {
    const { engine, channel } = resolveBrowserEngine(browserType);
    const defaultViewport = { width: 1280, height: 800 };
    const launchArgs = await buildLaunchArgsWithDns(defaultViewport);

    console.log(
      `🌐 [Playwright] Launching single shared ${browserType} browser...`,
    );

    let browser: Browser;
    try {
      browser = await engine.launch({
        headless,
        channel,
        ignoreDefaultArgs: ["--enable-automation", "--enable-blink-features"],
        args: launchArgs,
      });
    } catch (launchErr: any) {
      if (launchErr?.message?.includes("Executable doesn't exist")) {
        autoInstallPlaywrightChromium();
        browser = await engine.launch({
          headless,
          channel,
          ignoreDefaultArgs: ["--enable-automation", "--enable-blink-features"],
          args: launchArgs,
        });
      } else {
        throw launchErr;
      }
    }

    try {
      const v = browser.version();
      const major = parseInt(v.split(".")[0], 10);
      if (major >= 100) {
        updateChromeMajor(major);
      }
    } catch {}
    browser.on("disconnected", () => {
      console.warn("[Playwright] Shared browser disconnected");
      sharedBrowser = null;
      for (const accountId of Array.from(accountPages.keys())) {
        cleanupPlaywrightAccountState(accountId);
      }
    });

    sharedBrowser = browser;
    return browser;
  })();

  try {
    return await sharedBrowserPromise;
  } finally {
    sharedBrowserPromise = null;
  }
}

// Header cache per account
interface AccountHeaderCache {
  headers: Record<string, string>;
  lastRefresh: number;
  refreshInProgress: boolean;
}

const headerCaches = new Map<string, AccountHeaderCache>();
// Real TTL measured from Qwen: auth token = 30 days. Anti-bot tokens remain stable
// across the browser session; cookies are dynamically updated from the browser context.
const HEADER_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours
const HEADER_REFRESH_THRESHOLD = 0.8; // Background refresh at 80% of TTL
const COOKIE_CACHE_TTL = 60 * 1000; // 1 minute (prevents returning stale expiring token after refresh)
const cookieCaches = new Map<string, { cookie: string; timestamp: number }>();
const lastAccountActivity = new Map<string, number>();
const lastKeepAliveNavigation = new Map<string, number>();
const lastProactiveTokenRefresh = new Map<string, number>();
const profileResetQueue = new Map<string, Promise<void>>();
let profileResetChain: Promise<void> = Promise.resolve();
let closingAllPlaywright = false;

type KillableProcess = {
  killed?: boolean;
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const HEADER_CAPTURE_SETTLE_MS = 1500;
const PLAYWRIGHT_MUTEX_WAIT_MS = 60_000;
const ACCOUNT_PAGE_OPERATION_TIMEOUT_MS = config.timeouts.page;
/**
 * The session probe in front of a header refresh only answers "is this account
 * still logged in". Header capture navigates again right after, so paying the
 * full navigation timeout here doubles the stall of a WAF-blocked account for
 * no extra information.
 */
const SESSION_PROBE_NAVIGATION_TIMEOUT_MS = 15_000;
/** Grace period for the intercepted completion request after the send is triggered. */
const HEADER_CAPTURE_TRIGGER_GRACE_MS = 20_000;
/**
 * First-send grace is short: the page is cold and the bx SDK has not computed
 * its tokens yet, so a cold page almost never produces a request from the first
 * send. Fail it fast and let the retry loop reload + re-send against the warm
 * SDK instead of stalling the boot for the full 15s.
 */
const FIRST_TRIGGER_GRACE_MS = 12_000;
/**
 * Sends (the initial one plus re-triggers) header capture may spend on getting a
 * completion request that actually carries the bx headers. The in-page SDK can
 * fire one before it finished computing its token, and dropping the account on
 * that first unlucky request costs five minutes of cooldown; a couple of extra
 * sends cover it while still failing a page that never produces them.
 */
const HEADER_CAPTURE_TRIGGER_ATTEMPTS = 3;
/**
 * After a capture definitively fails, the next caller must not immediately
 * re-enter another full capture on the same stuck page: the personalization
 * sync would burn ~70s per request re-trying a page that just proved it cannot
 * send. A short negative cache turns that loop into a fast failure until the
 * page has had time to recover (reload, re-auth, challenge cooldown expiry).
 */
const HEADER_CAPTURE_FAILURE_BACKOFF_MS = 30_000;
const lastHeaderCaptureFailureAt = new Map<string, number>();
/**
 * While a send is in its grace window, poll for a challenge that appeared
 * after the click (the SPA fetches /api/v2/chats/new first; a punish there or
 * a modal/captcha overlay leaves the send inert and silent).
 */
const HEADER_CAPTURE_CHALLENGE_WATCH_MS = 2_500;
/**
 * A healthy Qwen chat page renders its input within a couple of seconds. When
 * it never does, the page is blocked (WAF interstitial, punish document, or a
 * cold SPA that failed to hydrate) and page.focus would wait out the 60s page
 * default, freezing the whole capture. Bound the wait well under the header
 * budget so a stuck page reloads and retries instead of hanging.
 */
const CHAT_INPUT_APPEAR_TIMEOUT_MS = 15_000;
/** Per-action bound for focus/fill/type once the input is already visible. */
const CHAT_INPUT_ACTION_TIMEOUT_MS = 10_000;

/**
 * Cheap DOM probe used by the header-capture grace watcher: is a Baxia/Aliyun
 * challenge surface currently visible? Runs in the utility world (DOM is
 * shared), so it sees the same elements the main-world widget renders.
 */
async function hasVisibleChallengeMarkers(page: Page): Promise<boolean> {
  if (typeof (page as any).evaluate !== "function") return false;
  try {
    return await page.evaluate(() => {
      const selectors = [
        "#nocaptcha",
        ".puzzle-captcha-container",
        ".puzzle-captcha-slider",
        'iframe[src*="_____tmd_____"]',
        '[id*="baxia"]',
      ];
      return selectors.some((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const rects = (el as HTMLElement).getClientRects?.();
        if (!rects || rects.length === 0) return false;
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      });
    });
  } catch {
    return false;
  }
}

export interface CaptureStuckDiagnostics {
  urlPath: string;
  title: string;
  /** Visible modal/dialog texts (bounded), e.g. new-account onboarding. */
  modals: string[];
  composerValueLength: number;
  sendDisabled: boolean | null;
}

/**
 * Snapshot of what is actually on screen when a capture send produced no
 * chats/new request. The grace watcher only recognises Baxia/Aliyun
 * challenge surfaces; a new-account onboarding/terms modal (or any other
 * overlay) otherwise leaves the failure indistinguishable from a dead
 * session in remote logs. Texts are bounded and only modal/dialog content
 * is sampled — never the composer's content beyond its length.
 */
export async function collectCaptureStuckDiagnostics(
  page: Page,
): Promise<CaptureStuckDiagnostics | null> {
  if (typeof (page as any).evaluate !== "function") return null;
  try {
    return await page.evaluate(() => {
      const modalSelector =
        '.ant-modal, [role="dialog"], [class*="modal" i], [class*="onboarding" i], [class*="welcome" i], [class*="age-confirm" i], [class*="age_confirm" i], [class*="age-gate" i], [class*="agegate" i], [class*="terms" i], [class*="verify" i]';
      const modals: string[] = [];
      const els = document.querySelectorAll(modalSelector);
      for (const el of els) {
        if (modals.length >= 4) break;
        const rects = (el as HTMLElement).getClientRects?.();
        if (!rects || rects.length === 0) continue;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const text = ((el as HTMLElement).innerText || el.textContent || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 220);
        if (text) modals.push(text);
      }
      const composer = document.querySelector(
        "textarea.message-input-textarea, textarea",
      ) as HTMLTextAreaElement | null;
      const sendBtn = document.querySelector(
        ".message-input-right-button-send .send-button, .message-input-right-button-send button, .chat-prompt-send-button, button.send-button",
      ) as HTMLButtonElement | null;
      return {
        urlPath: location.pathname,
        title: document.title || "",
        modals,
        composerValueLength: composer ? composer.value.length : -1,
        sendDisabled: sendBtn
          ? Boolean(
              sendBtn.disabled ||
                sendBtn.classList.contains("disabled") ||
                sendBtn.getAttribute("aria-disabled") === "true",
            )
          : null,
      };
    });
  } catch {
    return null;
  }
}

/**
 * A challenge blocking the chat page makes the send button inert, so header
 * capture would wait out its whole timeout and report the account as broken.
 * Clearing the challenge first is what keeps that from cooling down a healthy
 * account for five minutes.
 */
async function clearVisibleChallenge(page: Page): Promise<void> {
  if (page.isClosed()) return;
  const currentUrl = typeof page.url === "function" ? page.url() : "";
  const isPunishChallengePage =
    currentUrl.includes("_____tmd_____") || currentUrl.includes("punish");
  // 1. Solve a slider/jigsaw challenge if present (Baxia NC or Aliyun WAF)
  if (config.captcha.enabled) {
    await solveVisibleCaptcha(page, {
      waitForMs: isPunishChallengePage
        ? Math.min(5_000, config.captcha.timeoutMs)
        : 0,
      maxAttempts: config.captcha.maxAttempts,
      retryDelayMs: config.captcha.retryDelayMs,
      settleMs: config.captcha.settleMs,
      sliderTimeoutMs: config.captcha.sliderTimeoutMs,
    }).catch(() => false);
  }

  // 2. Dismiss any overlay modals (Welcome to Qwen, Terms/Consent, Whats New, etc.)
  // that can block the chat textarea or send button
  try {
    const modalCloseSelectors = [
      ".ant-modal-close",
      ".ant-modal-close-x",
      "button.ant-modal-close",
      "button[aria-label*='Close' i]",
      "button[aria-label*='Fechar' i]",
      ".index-module__whats-new-modal-close",
      ".age-confirmation-modal button",
      ".age-confirmation-modal .qwen-chat-v2-btn-black",
      "button:has-text('Continuar')",
      "button:has-text('Continue')",
      "button:has-text('Cancel')",
      "button:has-text('Cancelar')",
      "button:has-text('I understand')",
      "button:has-text('Entendi')",
      "button:has-text('OK')",
    ];
    for (const sel of modalCloseSelectors) {
      if (page.isClosed()) return;
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 150 }).catch(() => false)) {
        await btn.click({ timeout: 500 }).catch(() => {});
        await sleep(200);
      }
    }
  } catch {}
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

function getBrowserProcess(context: BrowserContext): KillableProcess | null {
  const browser = context.browser();
  const maybeBrowser = browser as unknown as {
    process?: () => KillableProcess | null;
  };
  return maybeBrowser.process?.() ?? null;
}

function touchAccountActivity(accountId: string): void {
  lastAccountActivity.set(accountId, Date.now());
}

/**
 * A browser generation hands the renderer the upstream fetch and returns
 * immediately, so the account mutex is free and no page operation happens for
 * the whole stream (see createQwenBrowserResponse in qwen.ts). Mutex idleness
 * plus a stale timestamp therefore describes a mid-flight account exactly like
 * a parked one — the stream lease is the only state held end to end, so the
 * maintenance paths have to ask for it before touching the page.
 */
function isAccountServingStream(accountId: string): boolean {
  if (!hasActiveAccountLease(accountId)) return false;
  // Keep the idle clock honest while the stream runs: without this the account
  // would count as idle since the request started, and a 10-minute generation
  // would be collectable the instant its lease is released.
  touchAccountActivity(accountId);
  return true;
}

export function getStealthScript(profile: FingerprintProfile): string {
  const profileJson = JSON.stringify(profile).replace(/</g, "\\u003c");
  return `
    (function() {
      try {
        const stealthHref = (window.location && window.location.href) || "";
        if (/captcha-open|aliyuncs\\.com|aliyun\\.com|alicdn\\.com|_____tmd_____|\\\/punish/i.test(stealthHref)) {
          return;
        }
      } catch (e) {}

      const PROFILE = ${profileJson};

      function mulberry32(seed) {
        return function() {
          seed |= 0;
          seed = (seed + 0x6d2b79f5) | 0;
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      }

      const audioRng = mulberry32(PROFILE.audioNoiseSeed);

      function isPunishChallengeContext() {
        try {
          const href = ((window.location && window.location.href) || "").toLowerCase();
          if (
            href.includes("_____tmd_____") ||
            href.includes("/punish") ||
            href.includes("x5secdata=")
          ) {
            return true;
          }
          return Boolean(
            document.querySelector?.(
              "#baxia-dialog, #baxia-punish, #nocaptcha, punish-component, [class*='puzzle-captcha'], [class*='scratch-captcha']",
            ),
          );
        } catch (e) {
          return false;
        }
      }

      function applyWebglReadPixelsNoise(gl, width, height, pixels) {
        if (!pixels || isPunishChallengeContext()) return;
        const canvas = gl && gl.canvas;
        if (canvas) {
          const id = (canvas.id || "").toLowerCase();
          const cls = (canvas.className || "").toLowerCase();
          if (
            id.includes("baxia") ||
            id.includes("nc_") ||
            id.includes("captcha") ||
            id.includes("punish") ||
            id.includes("nocaptcha") ||
            cls.includes("baxia") ||
            cls.includes("nc_") ||
            cls.includes("captcha") ||
            cls.includes("puzzle-captcha") ||
            cls.includes("scratch-captcha")
          ) {
            return;
          }
        }
        const rng = mulberry32((PROFILE.webglNoiseSeed ^ ((width | 0) << 16) ^ (height | 0)) | 0);
        const maxPixels = Math.min(pixels.length, 10000);
        for (let i = 0; i < maxPixels; i++) {
          if (rng() < 0.03) {
            pixels[i] = Math.min(255, Math.max(0, pixels[i] + (rng() > 0.5 ? 1 : -1)));
          }
        }
      }

      // --- Function.prototype.toString spoofing via WeakSet ---
      const nativeToString = Function.prototype.toString;
      const spoofedFunctions = new WeakSet();

      Function.prototype.toString = function() {
        if (spoofedFunctions.has(this)) {
          return 'function ' + (this.name || '') + '() { [native code] }';
        }
        return nativeToString.call(this);
      };
      spoofedFunctions.add(Function.prototype.toString);

      // --- Prototype-chain patching helper (harder to detect) ---
      function defineOnPrototype(obj, prop, value) {
        const proto = Object.getPrototypeOf(obj);
        if (!proto) return;
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (desc && desc.configurable) {
          const getter = typeof value === 'function' ? value : () => value;
          Object.defineProperty(proto, prop, {
            get: getter,
            configurable: true,
            enumerable: desc.enumerable !== false,
          });
          spoofedFunctions.add(getter);
        }
      }

      // --- navigator.webdriver ---
      try {
        const proto = Object.getPrototypeOf(navigator);
        const desc = Object.getOwnPropertyDescriptor(proto, 'webdriver');
        if (desc && desc.configurable) {
          Object.defineProperty(proto, 'webdriver', {
            get: () => undefined,
            configurable: true,
            enumerable: true,
          });
          spoofedFunctions.add(Object.getOwnPropertyDescriptor(proto, 'webdriver').get);
        }
      } catch(e) {}

      // iframe-based webdriver bypass
      try {
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        document.documentElement.appendChild(iframe);
        const iframeNav = iframe.contentWindow.navigator;
        const cleanWebdriver = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(iframeNav), 'webdriver');
        if (cleanWebdriver && cleanWebdriver.get) {
          Object.defineProperty(Object.getPrototypeOf(iframeNav), 'webdriver', {
            get: () => undefined,
            configurable: true,
            enumerable: true,
          });
        }
        document.documentElement.removeChild(iframe);
      } catch(e) {}

      // --- Identity ---
      defineOnPrototype(navigator, 'userAgent', PROFILE.userAgent);
      defineOnPrototype(navigator, 'appVersion', PROFILE.appVersion);
      defineOnPrototype(navigator, 'platform', 'Win32');

      // --- userAgentData ---
      try {
        const userAgentData = {
          brands: PROFILE.brands,
          mobile: false,
          platform: 'Windows',
          getHighEntropyValues: async (hints) => {
            return {
              brands: PROFILE.fullVersionList,
              mobile: false,
              platform: 'Windows',
              platformVersion: PROFILE.platformVersion,
              architecture: PROFILE.architecture,
              bitness: PROFILE.bitness,
              model: '',
              uaFullVersion: PROFILE.chromeVersion,
              fullVersionList: PROFILE.fullVersionList,
              wow64: false,
            };
          },
          toJSON: () => ({
            brands: PROFILE.brands,
            mobile: false,
            platform: 'Windows',
          }),
        };
        defineOnPrototype(navigator, 'userAgentData', userAgentData);
      } catch(e) {}

      // --- Languages / hardware ---
      defineOnPrototype(navigator, 'languages', Object.freeze(PROFILE.languages));
      defineOnPrototype(navigator, 'language', PROFILE.locale);
      defineOnPrototype(navigator, 'hardwareConcurrency', PROFILE.hardwareConcurrency);
      defineOnPrototype(navigator, 'deviceMemory', PROFILE.deviceMemory);
      defineOnPrototype(navigator, 'maxTouchPoints', 0);
      defineOnPrototype(navigator, 'vendor', 'Google Inc.');
      defineOnPrototype(screen, 'colorDepth', PROFILE.colorDepth);
      defineOnPrototype(screen, 'pixelDepth', PROFILE.pixelDepth);

      // --- outerWidth/outerHeight (headless detection) ---
      try {
        if (window.outerWidth === 0 || window.outerHeight === 0) {
          Object.defineProperty(window, 'outerWidth', { get: () => window.innerWidth + PROFILE.outerWidthOffset });
          Object.defineProperty(window, 'outerHeight', { get: () => window.innerHeight + PROFILE.outerHeightOffset });
        }
      } catch(e) {}

      // --- chrome object (realistic) ---
      window.chrome = {
        runtime: {
          onConnect: Object.create(null),
          onMessage: Object.create(null),
          sendMessage: function() {},
          connect: function() { return { onMessage: Object.create(null), postMessage: function() {} }; },
        },
        loadTimes: function() {
          return {
            requestTime: Date.now() / 1000,
            startLoadTime: Date.now() / 1000,
            commitLoadTime: Date.now() / 1000,
            finishDocumentLoadTime: Date.now() / 1000,
            finishLoadTime: Date.now() / 1000,
            firstPaintTime: Date.now() / 1000,
            firstPaintAfterLoadTime: 0,
            navigationType: 'Other',
            wasFetchedViaSpdy: false,
            wasNpnNegotiated: true,
            npnNegotiatedProtocol: 'http/1.1',
            wasAlternateProtocolAvailable: false,
            alternateProtocol: '',
          };
        },
        csi: function() {
          return {
            startE: Date.now(),
            onloadT: Date.now(),
            pageT: Math.random() * 1000,
            tran: 15,
          };
        },
        app: {
          isInstalled: false,
          getDetails: function() { return null; },
          getIsInstalled: function() { return false; },
          InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
          RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        },
      };

      // --- permissions ---
      const originalQuery = window.navigator.permissions.query;
      window.navigator.permissions.query = (parameters) =>
        parameters.name === 'notifications'
          ? Promise.resolve({ state: (typeof Notification !== 'undefined' ? Notification.permission : 'default'), onchange: null })
          : originalQuery(parameters);
      spoofedFunctions.add(window.navigator.permissions.query);

      // --- WebGL getParameter ---
      const getParameter = WebGLRenderingContext.prototype.getParameter;
      WebGLRenderingContext.prototype.getParameter = function(parameter) {
        if (parameter === 37445) return PROFILE.webglVendor;
        if (parameter === 37446) return PROFILE.webglRenderer;
        return getParameter.apply(this, arguments);
      };
      spoofedFunctions.add(WebGLRenderingContext.prototype.getParameter);

      if (typeof WebGL2RenderingContext !== 'undefined') {
        const getParameter2 = WebGL2RenderingContext.prototype.getParameter;
        WebGL2RenderingContext.prototype.getParameter = function(parameter) {
          if (parameter === 37445) return PROFILE.webglVendor;
          if (parameter === 37446) return PROFILE.webglRenderer;
          return getParameter2.apply(this, arguments);
        };
        spoofedFunctions.add(WebGL2RenderingContext.prototype.getParameter);
      }

      // --- WebGL readPixels noise ---
      const _readPixels = WebGLRenderingContext.prototype.readPixels;
      WebGLRenderingContext.prototype.readPixels = function(x, y, width, height, format, type, pixels) {
        _readPixels.apply(this, arguments);
        applyWebglReadPixelsNoise(this, width, height, pixels);
      };
      spoofedFunctions.add(WebGLRenderingContext.prototype.readPixels);

      if (typeof WebGL2RenderingContext !== 'undefined') {
        const _readPixels2 = WebGL2RenderingContext.prototype.readPixels;
        WebGL2RenderingContext.prototype.readPixels = function(x, y, width, height, format, type, pixels) {
          _readPixels2.apply(this, arguments);
          applyWebglReadPixelsNoise(this, width, height, pixels);
        };
        spoofedFunctions.add(WebGL2RenderingContext.prototype.readPixels);
      }

      // --- navigator.connection ---
      Object.defineProperty(navigator, 'connection', {
        get: () => ({
          effectiveType: '4g',
          rtt: 50,
          downlink: 10,
          saveData: false,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      });

      // --- Plugins / MimeTypes (realistic structure) ---
      (function() {
        function makeMime(desc, suffixes, type) {
          return { description: desc, suffixes: suffixes, type: type };
        }
        function attachPlugin(mime, plugin) {
          Object.defineProperty(mime, 'enabledPlugin', {
            value: plugin,
            enumerable: false,
            configurable: true,
            writable: true,
          });
        }
        const pdfMime = makeMime('Portable Document Format', 'pdf', 'application/pdf');
        const pdfxMime = makeMime('Portable Document Format', 'pdf', 'text/pdf');
        const pdfPlugin = {
          name: 'PDF Viewer',
          description: 'Portable Document Format',
          filename: 'internal-pdf-viewer',
          length: 2,
          0: pdfMime,
          1: pdfxMime,
        };
        attachPlugin(pdfMime, pdfPlugin);
        attachPlugin(pdfxMime, pdfPlugin);

        const chromePdfMime = makeMime('Portable Document Format', 'pdf', 'application/pdf');
        const chromePdfMime2 = makeMime('Portable Document Format', 'pdf', 'text/pdf');
        const chromePdfPlugin = {
          name: 'Chrome PDF Viewer',
          description: 'Portable Document Format',
          filename: 'internal-pdf-viewer',
          length: 2,
          0: chromePdfMime,
          1: chromePdfMime2,
        };
        attachPlugin(chromePdfMime, chromePdfPlugin);
        attachPlugin(chromePdfMime2, chromePdfPlugin);

        const nativePlugin = {
          name: 'Native Client',
          description: '',
          filename: 'internal-nacl-plugin',
          length: 2,
          0: makeMime('Native Client Executable', '', 'application/x-nacl'),
          1: makeMime('Portable Native Client Executable', '', 'application/x-pnacl'),
        };
        attachPlugin(nativePlugin[0], nativePlugin);
        attachPlugin(nativePlugin[1], nativePlugin);
        const pluginsList = [pdfPlugin, chromePdfPlugin, nativePlugin];
        const mimeList = [pdfMime, pdfxMime, chromePdfMime, chromePdfMime2, nativePlugin[0], nativePlugin[1]];

        function makeNamedNodeMap(items, namedEntries) {
          const arr = [...items];
          for (const [k, v] of namedEntries) arr[k] = v;
          arr.item = function(i) { return this[i] || null; };
          arr.namedItem = function(name) { return this[name] || null; };
          arr.refresh = function() {};
          return arr;
        }

        const pluginEntries = pluginsList.map((p) => [p.name, p]);
        const mimeEntries = mimeList.map((m) => [m.type, m]);

        const pluginsArr = makeNamedNodeMap(pluginsList, pluginEntries);
        const mimeArr = makeNamedNodeMap(mimeList, mimeEntries);

        defineOnPrototype(navigator, 'plugins', pluginsArr);
        defineOnPrototype(navigator, 'mimeTypes', mimeArr);
      })();

      // --- Canvas fingerprint noise ---
      (function() {
        const _toDataURL = HTMLCanvasElement.prototype.toDataURL;
        const _toBlob = HTMLCanvasElement.prototype.toBlob;
        const _getImageData = CanvasRenderingContext2D.prototype.getImageData;
        const noisyCanvases = new WeakSet();

        function isCaptchaCanvas(canvas) {
          try {
            if (isPunishChallengeContext()) return true;
            if (!canvas) return false;
            const id = (canvas.id || "").toLowerCase();
            const cls = (canvas.className || "").toLowerCase();
            return (
              id.includes("baxia") ||
              id.includes("nc_") ||
              id.includes("captcha") ||
              id.includes("punish") ||
              id.includes("nocaptcha") ||
              cls.includes("baxia") ||
              cls.includes("nc_") ||
              cls.includes("captcha") ||
              cls.includes("puzzle-captcha") ||
              cls.includes("scratch-captcha") ||
              Boolean(
                canvas.closest?.(
                  "#baxia-dialog, #baxia-punish, #nocaptcha, punish-component, [class*='baxia'], [class*='nc_'], [class*='puzzle-captcha'], [class*='scratch-captcha'], .auth-layout",
                ),
              )
            );
          } catch(e) {
            return false;
          }
        }

        function addNoise(canvas) {
          try {
            if (isCaptchaCanvas(canvas) || noisyCanvases.has(canvas)) return;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            noisyCanvases.add(canvas);
            const style = ctx.fillStyle;
            ctx.fillStyle = 'rgba(255,255,255,0.01)';
            ctx.fillRect(0, 0, 1, 1);
            ctx.fillStyle = style;
          } catch(e) {}
        }

        HTMLCanvasElement.prototype.toDataURL = function(...args) {
          addNoise(this);
          return _toDataURL.apply(this, args);
        };
        spoofedFunctions.add(HTMLCanvasElement.prototype.toDataURL);

        HTMLCanvasElement.prototype.toBlob = function(...args) {
          addNoise(this);
          return _toBlob.apply(this, args);
        };
        spoofedFunctions.add(HTMLCanvasElement.prototype.toBlob);

        CanvasRenderingContext2D.prototype.getImageData = function(x, y, w, h) {
          const imageData = _getImageData.apply(this, arguments);
          if (isCaptchaCanvas(this.canvas)) {
            return imageData;
          }
          const rng = mulberry32((PROFILE.canvasNoiseSeed ^ ((w | 0) << 16) ^ (h | 0)) | 0);
          const data = imageData.data;
          const maxPixels = Math.min(data.length / 4, 2500);
          for (let i = 0; i < maxPixels * 4; i += 4) {
            if (rng() < 0.05) {
              data[i] = Math.min(255, Math.max(0, data[i] + (rng() > 0.5 ? 1 : -1)));
              data[i+1] = Math.min(255, Math.max(0, data[i+1] + (rng() > 0.5 ? 1 : -1)));
              data[i+2] = Math.min(255, Math.max(0, data[i+2] + (rng() > 0.5 ? 1 : -1)));
            }
          }
          return imageData;
        };
        spoofedFunctions.add(CanvasRenderingContext2D.prototype.getImageData);
      })();

      // --- Audio fingerprint noise ---
      (function() {
        if (typeof OfflineAudioContext === 'undefined') return;
        const _startRendering = OfflineAudioContext.prototype.startRendering;
        OfflineAudioContext.prototype.startRendering = function() {
          return _startRendering.apply(this, arguments).then(buffer => {
            try {
              for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
                const data = buffer.getChannelData(ch);
                for (let i = 0; i < Math.min(data.length, 100); i++) {
                  data[i] += (audioRng() - 0.5) * 1e-7;
                }
              }
            } catch(e) {}
            return buffer;
          });
        };
        spoofedFunctions.add(OfflineAudioContext.prototype.startRendering);
      })();

      // --- Remove ChromeDriver artifacts ---
      try {
        const keys = Object.keys(document);
        for (const key of keys) {
          if (key.startsWith('$cdc_') || key.startsWith('$wdc_')) {
            delete document[key];
          }
        }
      } catch(e) {}

      // --- Filter performance entries (hide addInitScript traces) ---
      try {
        if (window.performance && window.performance.getEntriesByType) {
          const originalGetEntries = window.performance.getEntriesByType.bind(window.performance);
          window.performance.getEntriesByType = function(type) {
            const entries = originalGetEntries(type);
            if (type === 'resource') {
              return entries.filter(e => !e.name.includes('__injectedScript') && !e.name.includes('addInitScript'));
            }
            return entries;
          };
          spoofedFunctions.add(window.performance.getEntriesByType);
        }
      } catch(e) {}

      // --- Auto-resolve birthday compliance & eliminate false logout markers ---
      try {
        localStorage.removeItem("qwen_token_logged_out_marker");
        const b = localStorage.getItem("qwen_account_birthday");
        if (b) {
          try {
            const parsed = JSON.parse(b);
            if (!parsed.birthday) {
              parsed.birthday = "1995-06-15";
              localStorage.setItem("qwen_account_birthday", JSON.stringify(parsed));
            }
          } catch {}
        }
      } catch(e) {}
    })();
  `;
}

function getHeaderCache(accountId: string): AccountHeaderCache {
  let cache = headerCaches.get(accountId);
  if (!cache) {
    cache = {
      headers: {},
      lastRefresh: 0,
      refreshInProgress: false,
    };
    headerCaches.set(accountId, cache);
  }
  return cache;
}

/**
 * Headers the capture must produce before a request may reach Qwen. With
 * QWEN_SEND_BX_UA=false (default, matching the real client) only the
 * cookie/UA/bx-v trio is required; bx-ua/bx-umidtoken are captured but never
 * injected, so their absence must not gate the pipeline.
 */
function requiredAntiBotHeaderKeys(): string[] {
  return config.qwen.sendBxUa
    ? ["cookie", "user-agent", "bx-ua", "bx-umidtoken", "bx-v"]
    : ["cookie", "user-agent", "bx-v"];
}

export function hasRequiredQwenHeaders(
  headers: Record<string, string>,
): boolean {
  return requiredAntiBotHeaderKeys().every((key) => Boolean(headers[key]?.trim()));
}

/**
 * Validate that all required anti-bot headers are present before making a
 * request. Fails early instead of sending an incomplete request that will
 * certainly be blocked by the WAF.
 */
export function assertAntiBotHeaders(
  headers: Record<string, string>,
  label: string,
): void {
  const missing = requiredAntiBotHeaderKeys().filter(
    (key) => !headers[key]?.trim(),
  );
  if (missing.length > 0) {
    throw new Error(
      `${label} missing required browser anti-bot headers: ${missing.join(", ")}`,
    );
  }
}

/**
 * Lightweight cookie refresh: update only the cookie string without a full
 * header re-capture. Used when the header cache is still valid but cookies
 * may have rotated.
 */
async function tryLightweightCookieRefresh(
  accountId: string,
  cache: AccountHeaderCache,
): Promise<boolean> {
  const page = accountPages.get(accountId);
  if (!page || page.isClosed()) return false;

  if (!hasRequiredQwenHeaders(cache.headers)) return false;

  try {
    const cookies = await withTimeout(
      page.context().cookies(),
      config.timeouts.page,
      `Cookie refresh timed out for ${accountId}`,
    );
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    cookieCaches.set(accountId, { cookie: cookieStr, timestamp: Date.now() });
    if (cache && cache.headers) {
      cache.headers["cookie"] = cookieStr;
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function getCookies(accountId: string, forceFresh = false): Promise<string> {
  const now = Date.now();
  if (!forceFresh) {
    const cached = cookieCaches.get(accountId);
    if (cached && now - cached.timestamp < COOKIE_CACHE_TTL) {
      return cached.cookie;
    }
  }

  const page = accountPages.get(accountId);
  if (!page || typeof page.context !== "function") return "";

  try {
    const context = page.context();
    if (!context || typeof context.cookies !== "function") return "";
    const cookies = await withTimeout(
      context.cookies(),
      config.timeouts.page,
      `Cookie retrieval timed out for ${accountId}`,
    );
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    cookieCaches.set(accountId, { cookie: cookieStr, timestamp: now });
    return cookieStr;
  } catch {
    return "";
  }
}

export async function getBasicHeaders(accountId: string): Promise<{
  cookie: string;
  userAgent: string;
  bxV: string;
  bxUa: string;
  bxUmidtoken: string;
  secChUa: string;
  secChUaMobile: string;
  secChUaPlatform: string;
  version: string;
}> {
  const cooldown = getAccountCooldownInfo(accountId);
  if (cooldown?.onCooldown && cooldown.reason === "WafChallenge") {
    throw new Error(
      `Account ${accountId} is in WafChallenge quarantine (${Math.ceil(cooldown.remainingMs / 1000)}s remaining); skipping header fetch`,
    );
  }

  const page = accountPages.get(accountId);
  if (!page) {
    throw new Error(`Playwright not initialized for account: ${accountId}`);
  }

  const inFlightInit = inFlightAccountInits.get(accountId);
  if (inFlightInit) {
    await inFlightInit.catch(() => {});
  }

  // Acquire mutex to prevent concurrent browser access
  const release = await acquireAccountMutex(
    accountId,
    `headers:${accountId.substring(0, 12)}`,
    Math.max(PLAYWRIGHT_MUTEX_WAIT_MS, config.timeouts.headers + 30_000),
  );
  try {
    const cooldownAfterLock = getAccountCooldownInfo(accountId);
    if (
      cooldownAfterLock?.onCooldown &&
      cooldownAfterLock.reason === "WafChallenge"
    ) {
      throw new Error(
        `Account ${accountId} entered WafChallenge quarantine while waiting for mutex`,
      );
    }
    const lockedPage = accountPages.get(accountId);
    if (!lockedPage || lockedPage.isClosed()) {
      throw new Error(`Playwright not initialized for account: ${accountId}`);
    }
    touchAccountActivity(accountId);
    // Get real user agent + client hints from the browser. They are constant
    // for the lifetime of the context, so they are fetched once and cached per
    // account to avoid CDP round-trips on every request. The client-hint
    // headers (sec-ch-ua / platform / mobile) are derived from the live
    // browser so the anti-bot fingerprint stays current instead of a hardcoded
    // Chrome version.
    let userAgent = cachedUserAgents.get(accountId) ?? "";
    let clientHints = {
      secChUa: "",
      secChUaMobile: "?0",
      secChUaPlatform: "",
      version: getQwenWebVersion(),
    };
    try {
      if (!userAgent) {
        const nav = await withTimeout(
          page.evaluate(() => {
            const ua = navigator.userAgent;
            const data = (navigator as unknown as {
              userAgentData?: { brands?: { brand: string; version: string }[]; platform?: string; mobile?: boolean };
            }).userAgentData;
            let secChUa = "";
            let platform = "";
            let mobile = "?0";
            if (data?.brands && Array.isArray(data.brands)) {
              secChUa = data.brands
                .map((b) => `${JSON.stringify(b.brand)};v="${b.version}"`)
                .join(", ");
              platform = data.platform || "";
              mobile = data.mobile ? "?1" : "?0";
            }
            let bundleVersion: string | null = null;
            let baxiaVersion: string | null = null;
            try {
              const el = document.querySelector('link[href*="qwen-chat-fe"], script[src*="qwen-chat-fe"], img[src*="qwen-chat-fe"]');
              const src = el ? (el.getAttribute("href") || el.getAttribute("src") || "") : "";
              const match = src.match(/qwen-chat-fe\/(\d+\.\d+\.\d+)/) || document.documentElement.innerHTML.match(/qwen-chat-fe\/(\d+\.\d+\.\d+)/);
              if (match) bundleVersion = match[1];
            } catch {}
            try {
              const baxia = (window as unknown as {
                baxiaCommon?: { version?: unknown };
              }).baxiaCommon;
              if (typeof baxia?.version === "string") {
                baxiaVersion = baxia.version;
              }
            } catch {}
            return { ua, secChUa, platform, mobile, bundleVersion, baxiaVersion };
          }),
          config.timeouts.page,
          `User-agent lookup timed out for ${accountId}`,
        );
        userAgent = nav.ua;
        if (nav.bundleVersion) {
          updateQwenWebVersion(nav.bundleVersion);
        }
        if (nav.baxiaVersion) {
          updateQwenBxVersion(nav.baxiaVersion);
        }
        cachedUserAgents.set(accountId, userAgent);
        const hints = getHeaderCache(accountId).headers;
        clientHints = {
          secChUa: nav.secChUa,
          secChUaMobile: nav.mobile,
          secChUaPlatform: nav.platform ? JSON.stringify(nav.platform) : "",
          version: nav.bundleVersion || hints["version"] || getQwenWebVersion(),
        };
        if (nav.secChUa) hints["sec-ch-ua"] = nav.secChUa;
        hints["sec-ch-ua-mobile"] = nav.mobile;
        if (nav.platform) hints["sec-ch-ua-platform"] = nav.platform;
      } else {
        const hints = getHeaderCache(accountId).headers;
        clientHints = {
          secChUa: hints["sec-ch-ua"] || "",
          secChUaMobile: hints["sec-ch-ua-mobile"] || "?0",
          secChUaPlatform: hints["sec-ch-ua-platform"] || "",
          version: hints["version"] || getQwenWebVersion(),
        };
      }
    } catch {
      userAgent = config.auth.userAgent;
    }

    const cache = getHeaderCache(accountId);
    const hadUsableHeaders = hasRequiredQwenHeaders(cache.headers);

    // Fast path: if headers are still fresh, just refresh cookies lightly
    const headersAge = Date.now() - cache.lastRefresh;
    if (
      hadUsableHeaders &&
      headersAge < HEADER_CACHE_TTL * HEADER_REFRESH_THRESHOLD
    ) {
      await tryLightweightCookieRefresh(accountId, cache);
      markAccountHeadersReady(accountId);
      const bxUa = cache.headers["bx-ua"];
      const bxUmidtoken = cache.headers["bx-umidtoken"];
      const bxV = cache.headers["bx-v"] || getQwenBxVersion();
      const cookie = await getCookies(accountId);
      return { cookie, userAgent, bxV, bxUa, bxUmidtoken, ...clientHints };
    }

    // No extended fast path past HEADER_CACHE_TTL. The previous behaviour kept
    // the cached bx-ua whenever the 30-day auth token was still valid and reset
    // lastRefresh, which laundered an arbitrarily old anti-bot banner forever:
    // every call pushed the age back to zero without recapturing. A valid auth
    // token says nothing about banner freshness, so past the TTL we fall
    // through to refreshHeadersInternal below (which retains the previous
    // cache only if the recapture itself fails).

    // Refresh headers if stale. A valid cached set remains usable when a
    // browser recapture transiently fails; a cold/partial cache must fail.
    let refreshedInThisCall = false;
    if (headersAge > HEADER_CACHE_TTL && !cache.refreshInProgress) {
      try {
        refreshedInThisCall = true;
        await refreshHeadersInternal(accountId);
      } catch (error) {
        if (!hadUsableHeaders) throw error;
        console.warn(
          `⚠️  [Playwright] Header refresh failed for ${accountId}; retaining the previous valid cache: ${getErrorMessage(error)}`,
        );
      }
    } else if (
      hadUsableHeaders &&
      headersAge > HEADER_CACHE_TTL * HEADER_REFRESH_THRESHOLD &&
      !cache.refreshInProgress &&
      // Header capture types into the chat input and sends a probe message on
      // the account's page. Doing that while the account is serving a stream
      // would mutate the live conversation (and can navigate the SPA), so the
      // proactive refresh waits until the account has no active lease.
      !hasActiveAccountLease(accountId)
    ) {
      // Background refresh at 70% TTL: keep headers fresh without blocking
      refreshHeadersInternal(accountId)
        .catch((error) => {
          console.warn(
            `⚠️  [Playwright] Background header refresh failed for ${accountId}: ${getErrorMessage(error)}`,
          );
        });
    }

    if (!hasRequiredQwenHeaders(cache.headers)) {
      try {
        const { getValidAuthSession } = await import("../core/database.ts");
        const persisted = getValidAuthSession(accountId);
        if (persisted) {
          const restoredHeaders: Record<string, string> = {
            cookie: persisted.cookie,
            "user-agent": persisted.userAgent,
            "bx-v": persisted.bxV,
            "bx-ua": persisted.bxUa,
            "bx-umidtoken": persisted.bxUmidtoken,
            ...(persisted.secChUa ? { "sec-ch-ua": persisted.secChUa } : {}),
            ...(persisted.secChUaMobile ? { "sec-ch-ua-mobile": persisted.secChUaMobile } : {}),
            ...(persisted.secChUaPlatform ? { "sec-ch-ua-platform": persisted.secChUaPlatform } : {}),
            ...(persisted.version ? { version: persisted.version } : {}),
          };
          if (hasRequiredQwenHeaders(restoredHeaders) && hasValidAuthToken(restoredHeaders.cookie)) {
            const page = accountPages.get(accountId);
            if (page && !page.isClosed()) {
              try {
                const cookiesToAdd = parseCookiesForBrowser(restoredHeaders.cookie);
                if (cookiesToAdd.length > 0) {
                  await page.context().addCookies(cookiesToAdd).catch(() => {});
                }
                const tokenMatch = restoredHeaders.cookie.match(/(?:^|;\s*)token=([^;]+)/);
                const rTokToSync = persisted.refreshToken || "";
                if ((tokenMatch || rTokToSync) && typeof page.evaluate === "function") {
                  const tok = tokenMatch ? decodeURIComponent(tokenMatch[1].trim()) : "";
                  await page.evaluate(({ t, r }) => {
                    try {
                      if (t) {
                        localStorage.setItem("token", t);
                        document.cookie = `token=${encodeURIComponent(t)}; path=/; domain=.qwen.ai; max-age=31536000`;
                      }
                      if (r) localStorage.setItem("refresh_token", r);
                    } catch {}
                  }, { t: tok, r: rTokToSync }).catch(() => {});
                }
              } catch {}
            }
            cache.headers = restoredHeaders;
            if (persisted.version) {
              updateQwenWebVersion(persisted.version);
            }
            if (persisted.bxV) {
              updateQwenBxVersion(persisted.bxV);
            }
            cache.lastRefresh = persisted.capturedAt;
            markAccountHeadersReady(accountId);
          }
        }
      } catch {}
    }

    if (!hasRequiredQwenHeaders(cache.headers) && !refreshedInThisCall) {
      console.log(
        `🔄 [Playwright] Missing required anti-bot headers for ${accountId}, triggering header interception...`,
      );
      try {
        await refreshHeadersInternal(accountId);
      } catch (error) {
        console.warn(
          `❌ [Playwright] Failed to auto-recover headers for ${accountId}: ${getErrorMessage(error)}`,
        );
      }
    }

    if (!hasRequiredQwenHeaders(cache.headers)) {
      throw new Error(
        `Required Qwen anti-fraud headers are unavailable for account: ${accountId}`,
      );
    }

    markAccountHeadersReady(accountId);
    const bxUa = cache.headers["bx-ua"];
    const bxUmidtoken = cache.headers["bx-umidtoken"];
    const bxV = cache.headers["bx-v"] || getQwenBxVersion();

    // Read cookie AFTER all refreshes (re-login may have updated it)
    cookieCaches.delete(accountId);
    const cookie = await getCookies(accountId, true);
    if (cache.headers) {
      cache.headers["cookie"] = cookie;
    }

    return {
      cookie,
      userAgent,
      bxV,
      bxUa,
      bxUmidtoken,
      ...clientHints,
    };
  } finally {
    release();
  }
}

async function resolveAccountCredentials(account: QwenAccount): Promise<QwenAccount> {
  if (account.password && account.password !== "***") {
    return account;
  }
  try {
    const { getAccountCredentials } = await import("../core/accounts.ts");
    const creds = getAccountCredentials(account.id);
    if (creds && creds.password && creds.password !== "***") {
      return creds;
    }
  } catch {}
  return account;
}

export async function initPlaywrightForAccount(
  rawAccount: QwenAccount,
  headless = config.playwright.headless,
  browserType: BrowserType = "chromium",
  options: { skipHeaderCapture?: boolean } = {},
): Promise<void> {
  const account = await resolveAccountCredentials(rawAccount);
  if (accountPages.has(account.id)) {
    return;
  }
  const existingInit = inFlightAccountInits.get(account.id);
  if (existingInit) {
    await existingInit;
    return;
  }

  let resolveInit!: () => void;
  let rejectInit!: (err: any) => void;
  const inFlightDeferred = new Promise<void>((res, rej) => {
    resolveInit = res;
    rejectInit = rej;
  });
  // Prevent UnhandledRejection if rejectInit is called when no concurrent callers are awaiting
  inFlightDeferred.catch(() => {});
  inFlightAccountInits.set(account.id, inFlightDeferred);

  const initPromise = (async () => {
    const release = await acquireAccountMutex(
      account.id,
      `init:${account.id.substring(0, 12)}`,
      Math.max(PLAYWRIGHT_MUTEX_WAIT_MS, 120_000),
    );
    try {
      // Double-check after acquiring lock
      if (accountPages.has(account.id)) {
        return;
      }

    // If a context limit is configured, make room BEFORE launching by evicting down to (max - 1)
    // so the new context brings total active contexts to at most max.
    if (config.playwright.maxActiveContexts > 0) {
      await evictIdlePlaywrightContextsToLimit(
        Math.max(1, config.playwright.maxActiveContexts - 1),
      ).catch(() => {});
    }

    const profilePath = getAccountProfilePath(account.id);
    const fingerprint = getFingerprintProfile(account.id);
    const { engine, channel } = resolveBrowserEngine(browserType);

    const launchOptions = {
      headless,
      channel,
      userAgent: fingerprint.userAgent,
      locale: fingerprint.locale,
      timezoneId: fingerprint.timezoneId,
      viewport: fingerprint.viewport,
      screen: fingerprint.viewport,
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      colorScheme: "light" as const,
      extraHTTPHeaders: {
        "sec-ch-ua": fingerprint.secChUa,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
      },
      ignoreDefaultArgs: ["--enable-automation", "--enable-blink-features"],
      args: await buildLaunchArgsWithDns(fingerprint.viewport),
    };

    let acctContext: BrowserContext;
    try {
      acctContext = await withTimeout(
        engine.launchPersistentContext(profilePath, launchOptions),
        30_000,
        `O navegador não iniciou em 30s para a conta ${maskEmail(account.email)}. Se o QwenProxy estiver rodando em outro terminal, feche-o antes de executar este comando.`,
      );
    } catch (launchErr: any) {
      if (launchErr?.message?.includes("Executable doesn't exist")) {
        autoInstallPlaywrightChromium();
        acctContext = await withTimeout(
          engine.launchPersistentContext(profilePath, launchOptions),
          30_000,
          `O navegador não iniciou em 30s para a conta ${maskEmail(account.email)}.`,
        );
      } else {
        throw launchErr;
      }
    }

    try {
      const v = acctContext.browser()?.version();
      if (v) {
        const major = parseInt(v.split(".")[0], 10);
        if (major >= 100) {
          updateChromeMajor(major);
        }
      }
    } catch {}

    try {
      // Comprehensive stealth scripts for anti-bot evasion
      await acctContext.addInitScript(getStealthScript(fingerprint));
      for (const hook of contextInitHooks) {
        await hook(acctContext);
      }

      // Block telemetry pixels, third-party trackers, ad scripts and heavy video/audio media to speed up page loads by 30-50%
      // Invariant 5: NEVER abort image or stylesheet requests needed by Baxia slider (Canvas tiles on img.alicdn.com)
      await acctContext.route("**/*", (route) => {
        const req = route.request();
        const url = req.url();
        const type = req.resourceType();

        // 1. Heavy video/audio media (never used for text completions)
        if (type === "media") {
          return route.abort().catch(() => {});
        }

        // 2. Google Tag Manager: fulfill with stub script to avoid runtime undefined errors
        if (url.includes("googletagmanager.com/gtag/js") || url.includes("google-analytics.com")) {
          return route.fulfill({
            status: 200,
            contentType: "application/javascript",
            body: "window.dataLayer=window.dataLayer||[];window.gtag=window.gtag||function(){dataLayer.push(arguments)};",
          }).catch(() => {});
        }

        // 3. Telemetry tracking pixels, ad networks and event monitors
        const isTelemetryOrTracker =
          url.includes("fourier.taobao.com") ||
          url.includes("googletagmanager") ||
          url.includes("analytics.google") ||
          url.includes("doubleclick.net") ||
          url.includes("connect.facebook") ||
          url.includes("facebook.com") ||
          url.includes("adjust.com") ||
          url.includes("ucweb.com") ||
          url.includes("hotjar.com") ||
          url.includes("clarity.ms") ||
          url.includes("/AWSC/et/"); // Alibaba Event Tracking (safe to block, verified)

        if (isTelemetryOrTracker) {
          if (type === "script") {
            return route.fulfill({
              status: 200,
              contentType: "application/javascript",
              body: "",
            }).catch(() => {});
          }
          if (type === "image") {
            return route.fulfill({
              status: 200,
              contentType: "image/gif",
              body: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
            }).catch(() => {});
          }
          return route.abort().catch(() => {});
        }

        return route.continue().catch(() => {});
      }).catch(() => {});

      // If native profile cookies are empty but a backup storage_state.json exists, restore cookies
      const storageState = loadStorageState(account.id);
      if (storageState) {
        try {
          const raw = fs.readFileSync(storageState, "utf8");
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            const currentCookies = await acctContext.cookies();
            if (currentCookies.length === 0) {
              await acctContext.addCookies(parsed.cookies).catch(() => {});
            }
          }
        } catch {}
      }

      // Persistent contexts may already contain an initial about:blank tab.
      // Reuse it instead of creating a second tab. Prefer a tab already on the
      // Qwen origin when one exists.
      const existingPages = acctContext.pages().filter((p) => !p.isClosed());
      const acctPage =
        existingPages.find((p) => p.url().startsWith(qwenOrigin())) ??
        existingPages[0] ??
        (await acctContext.newPage());

      // Close any extra blank tabs that may have been created by the browser
      // profile/startup, but keep the primary page selected above.
      for (const extraPage of existingPages.slice(1)) {
        if (extraPage !== acctPage && extraPage.url() === "about:blank") {
          await extraPage.close({ runBeforeUnload: false }).catch(() => {});
        }
      }

      acctPage.setDefaultTimeout(config.timeouts.page);
      acctPage.setDefaultNavigationTimeout(config.timeouts.navigation);
      accountContexts.set(account.id, acctContext);
      accountPages.set(account.id, acctPage);
      installContextDeathHandlers(account.id, acctContext, acctPage);
      touchAccountActivity(account.id);

      // 1. Fast boot: if fresh anti-bot headers exist in SQLite (< 2 hours), restore them instantly.
      // If older, inject stored auth cookies/refresh_token so the session is authenticated,
      // but let Playwright capture fresh anti-bot headers to avoid upstream WAF challenges.
      let restoredFromDb = false;
      let pendingStorageSync: { t: string; r: string } | null = null;
      if (!options.skipHeaderCapture) {
        try {
          const { getValidAuthSession, getStoredAuthSession } = await import("../core/database.ts");
          const persisted = getValidAuthSession(account.id);
          const stored = persisted || getStoredAuthSession(account.id);

          if (stored?.cookie) {
            // Inject cookies into Chromium browser context so in-page requests are authenticated
            try {
              const cookiesToAdd = parseCookiesForBrowser(stored.cookie);
              if (cookiesToAdd.length > 0) {
                await acctContext.addCookies(cookiesToAdd).catch(() => {});
              }
              const tokenMatch = stored.cookie.match(/(?:^|;\s*)token=([^;]+)/);
              const rTokToSync = stored.refreshToken || "";
              if (tokenMatch || rTokToSync) {
                const tok = tokenMatch ? decodeURIComponent(tokenMatch[1].trim()) : "";
                pendingStorageSync = { t: tok, r: rTokToSync };
                // Only write localStorage when already on the Qwen origin; about:blank throws SecurityError.
                if (!acctPage.isClosed() && acctPage.url().startsWith(qwenOrigin())) {
                  await acctPage.evaluate(({ t, r }) => {
                    try {
                      if (t) {
                        localStorage.setItem("token", t);
                        document.cookie = `token=${encodeURIComponent(t)}; path=/; domain=.qwen.ai; max-age=31536000`;
                      }
                      if (r) localStorage.setItem("refresh_token", r);
                    } catch {}
                  }, pendingStorageSync).catch(() => {});
                  pendingStorageSync = null;
                }
              }
            } catch {}
          }

          if (persisted) {
            const restoredHeaders: Record<string, string> = {
              cookie: persisted.cookie,
              "user-agent": persisted.userAgent,
              "bx-v": persisted.bxV,
              "bx-ua": persisted.bxUa,
              "bx-umidtoken": persisted.bxUmidtoken,
              ...(persisted.secChUa ? { "sec-ch-ua": persisted.secChUa } : {}),
              ...(persisted.secChUaMobile ? { "sec-ch-ua-mobile": persisted.secChUaMobile } : {}),
              ...(persisted.secChUaPlatform ? { "sec-ch-ua-platform": persisted.secChUaPlatform } : {}),
              ...(persisted.version ? { version: persisted.version } : {}),
            };
            if (hasRequiredQwenHeaders(restoredHeaders) && hasValidAuthToken(restoredHeaders.cookie)) {
              try {
                // Read live cookies from browser context
                const liveCookies = await acctContext.cookies();
                if (liveCookies.length > 0 && liveCookies.some((c) => c.name === "token")) {
                  restoredHeaders.cookie = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
                  cookieCaches.set(account.id, { cookie: restoredHeaders.cookie, timestamp: Date.now() });
                }
              } catch {}

              const cache = getHeaderCache(account.id);
              cache.headers = restoredHeaders;
              if (persisted.version) {
                updateQwenWebVersion(persisted.version);
              }
              if (persisted.bxV) {
                updateQwenBxVersion(persisted.bxV);
              }
              cache.lastRefresh = persisted.capturedAt;
              markAccountHeadersReady(account.id);
              restoredFromDb = true;
              console.log(
                `⚡ [Playwright] Restored anti-bot headers from database for ${maskEmail(account.email)} (age: ${Math.round((Date.now() - persisted.capturedAt) / 60000)}m, bypassed UI typing)`,
              );
            }
          }
        } catch {}
      }

      if (restoredFromDb) {
        if (!acctPage.isClosed() && (acctPage.url() === "about:blank" || !acctPage.url().startsWith(qwenOrigin()))) {
          try {
            await acctPage.goto(qwenUrl("/"), {
              waitUntil: "domcontentloaded",
              timeout: Math.min(config.timeouts.navigation, 20_000),
            });
            await sleep(200);
          } catch (err: any) {
            if (!err?.message?.includes("ERR_ABORTED")) {
              console.warn(
                `⚠️  [Playwright] Background navigation warning for ${maskEmail(account.email)}: ${err.message}`,
              );
            }
          }
        }

        // If the session restored from SQLite has an expired access token (e.g. was in standby for hours/days),
        // proactively refresh it in-page now with the 30-day refresh_token instead of waiting for the first chat
        // request to hit an upstream 401 and trigger a slow re-auth / captcha loop.
        const currentCache = getHeaderCache(account.id);
        const currentCookie = currentCache?.headers?.cookie || "";
        if (currentCookie && isTokenExpiringSoon(currentCookie, 5)) {
          try {
            const refreshRes = await refreshAccountToken(account.id);
            if (refreshRes.success) {
              console.log(
                `⚡ [Playwright] Silently refreshed expired token restored from DB for ${maskEmail(account.email)}`,
              );
              if (!acctPage.isClosed()) {
                await acctPage.goto(qwenUrl("/"), {
                  waitUntil: "domcontentloaded",
                  timeout: Math.min(config.timeouts.navigation, 20_000),
                }).catch(() => {});
                await sleep(200);
              }
            }
          } catch (err: any) {
            console.warn(
              `⚠️  [Playwright] Failed to proactively refresh expired token from DB for ${maskEmail(account.email)}: ${err?.message || err}`,
            );
          }
        }
        return;
      }

      // 2. Initial setup for fresh accounts without prior session: check cookies or authenticate
      const cookies = await acctContext.cookies();
      const hasAuthCookie = cookies.some(
        (c) =>
          c.name.toLowerCase().includes("token") ||
          c.name.toLowerCase().includes("session"),
      );

      let initialLoginAttempted = false;
      if (!hasAuthCookie && account.email && account.password) {
        initialLoginAttempted = true;
        const loggedIn = await loginToQwen(account.id, account.email, account.password);
        if (!loggedIn) {
          throw new Error(
            `Authentication failed for account ${maskEmail(account.email)}`,
          );
        }
      }

      // Initial navigation to chat home and real session/guest verification.
      // If loginToQwen just ran and already placed acctPage on chat home, avoid a
      // duplicate goto("/") that can trigger AliyunCaptcha mid-hydration.
      try {
        const preNavUrl = acctPage.isClosed() ? "" : acctPage.url();
        const needsHomeNav =
          !initialLoginAttempted ||
          !preNavUrl.startsWith(qwenOrigin()) ||
          preNavUrl.includes("/auth") ||
          preNavUrl.includes("/login");
        if (needsHomeNav) {
          await acctPage.goto(qwenUrl("/"), {
            waitUntil: "domcontentloaded",
            timeout: config.timeouts.navigation,
          });
          await sleep(1500);
        }
        if (pendingStorageSync && !acctPage.isClosed() && acctPage.url().startsWith(qwenOrigin())) {
          await acctPage.evaluate(({ t, r }) => {
            try {
              if (t && !localStorage.getItem("token")) {
                localStorage.setItem("token", t);
                document.cookie = `token=${encodeURIComponent(t)}; path=/; domain=.qwen.ai; max-age=31536000`;
              }
              if (r && !localStorage.getItem("refresh_token")) {
                localStorage.setItem("refresh_token", r);
              }
            } catch {}
          }, pendingStorageSync).catch(() => {});
          pendingStorageSync = null;
        }
        const currentUrl = acctPage.url();
        const isAuthUrl = currentUrl.includes("/auth") || currentUrl.includes("/login");
        let pageLoggedIn = !isAuthUrl && (await isPageLoggedIn(acctPage, 10_000));
        if (!pageLoggedIn) {
          // Try fast silent token refresh first (supports OTP/passwordless and stale 15m tokens).
          const refreshRes = await refreshAccountToken(account.id).catch(() => ({ success: false }));
          if (refreshRes.success && !acctPage.isClosed()) {
            await acctPage.goto(qwenUrl("/"), {
              waitUntil: "domcontentloaded",
              timeout: config.timeouts.navigation,
            });
            await sleep(1500);
            const refreshedUrl = acctPage.url();
            pageLoggedIn =
              !refreshedUrl.includes("/auth") &&
              !refreshedUrl.includes("/login") &&
              (await isPageLoggedIn(acctPage, 10_000));
          }
        }
        if (!pageLoggedIn && !initialLoginAttempted && account.email && account.password) {
          console.log(
            `[Playwright] Initial login needed for ${maskEmail(account.email)}, authenticating...`,
          );
          const loggedIn = await loginToQwen(account.id, account.email, account.password);
          if (!loggedIn) {
            throw new Error(
              `Authentication failed for account ${maskEmail(account.email)}`,
            );
          }
          if (!acctPage.isClosed()) {
            await acctPage.goto(qwenUrl("/"), {
              waitUntil: "domcontentloaded",
              timeout: config.timeouts.navigation,
            });
            await sleep(1500);
            pageLoggedIn =
              !acctPage.url().includes("/auth") &&
              !acctPage.url().includes("/login") &&
              (await isPageLoggedIn(acctPage, 10_000));
          }
        }
        if (!pageLoggedIn) {
          let diagSummary = "";
          try {
            if (!acctPage.isClosed()) {
              diagSummary = await acctPage.evaluate(async () => {
                const btns: string[] = [];
                for (const el of Array.from(document.querySelectorAll("button, a, [role='button']"))) {
                  const t = String((el as any).innerText || el.textContent || "").trim().replace(/\s+/g, " ");
                  if (t && t.length <= 32) btns.push(t);
                  if (btns.length >= 12) break;
                }
                const tok = (localStorage.getItem("token") || "").trim();
                const hdrs: Record<string, string> = tok ? { Authorization: `Bearer ${tok}` } : {};
                let v1 = "err";
                try {
                  const r1 = await fetch("/api/v1/auths/", { credentials: "include", headers: hdrs, signal: AbortSignal.timeout(2500) });
                  v1 = `${r1.status}`;
                } catch {}
                let v2 = "err";
                try {
                  const r2 = await fetch("https://auth.qwen.ai/api/v2/auths/", { credentials: "include", headers: hdrs, signal: AbortSignal.timeout(2500) });
                  const j2: any = await r2.json().catch(() => null);
                  v2 = `${r2.status}:${j2?.success}:${JSON.stringify(j2?.data || j2).slice(0, 120)}`;
                } catch {}
                let setSt = "err";
                try {
                  const rs = await fetch("/api/v2/users/user/settings", { credentials: "include", headers: hdrs, signal: AbortSignal.timeout(2500) });
                  const js: any = await rs.json().catch(() => null);
                  setSt = `${rs.status}:${js?.success}:${js?.data?.code || ""}`;
                } catch {}
                const marker = Boolean(localStorage.getItem("qwen_token_logged_out_marker"));
                return `url=${location.pathname} lsTokLen=${tok.length} marker=${marker} v1=${v1} v2=${v2} settings=${setSt} btns=${JSON.stringify(btns)}`;
              });
            }
          } catch {}
          throw new Error(
            `Authentication failed for account ${maskEmail(account.email)}: page remained in guest/unauthenticated state${diagSummary ? ` (${diagSummary})` : ""}`,
          );
        }
      } catch (err: any) {
        if (err?.message?.includes("Authentication failed for account")) {
          throw err;
        }
        console.warn(
          `⚠️  [Playwright] Initial navigation check for ${maskEmail(account.email)}: ${err.message}`,
        );
      }

      if (!options.skipHeaderCapture && !isAccountHeadersReady(account.id)) {
        // If the profile holds an expired/expiring 15m access token, renew it
        // silently BEFORE header capture so attempt 1 does not stall typing
        // into an expired session.
        try {
          const liveCookies = await acctContext.cookies();
          const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
          if (hasValidAuthToken(cookieStr) && isTokenExpiringSoon(cookieStr, 2)) {
            const refreshRes = await refreshAccountToken(account.id).catch(() => ({ success: false }));
            if (refreshRes?.success && !acctPage.isClosed()) {
              await acctPage.goto(qwenUrl("/"), {
                waitUntil: "domcontentloaded",
                timeout: config.timeouts.navigation,
              }).catch(() => {});
              await sleep(1500);
            }
          }
        } catch {}
        (acctPage as any).__qwenChatHomeLoaded = true;
        await captureQwenHeaders(account.id);
      }

      // Header capture may leave the UI on a punish or auth page. Return the
      // primary tab to the canonical chat home only when not already on a clean Qwen page.
      if (!acctPage.isClosed()) {
        try {
          const currentUrl = new URL(acctPage.url());
          if (
            currentUrl.origin !== qwenOrigin() ||
            currentUrl.pathname.includes("/auth") ||
            currentUrl.pathname.includes("/login") ||
            currentUrl.pathname.includes("_____tmd_____")
          ) {
            await acctPage.goto(qwenUrl("/"), {
              waitUntil: "domcontentloaded",
              timeout: config.timeouts.navigation,
            });
          }
        } catch {
          // Non-fatal: the next normal operation will navigate back.
        }
      }

      touchAccountActivity(account.id);
    } catch (error) {
      await closePlaywrightContextBestEffort(account.id, acctContext, { skipStorageSave: true });
      cleanupPlaywrightAccountState(account.id);
      throw error;
    }
    } finally {
      release();
    }
    await evictIdlePlaywrightContextsToLimit().catch(() => {});
  })();

  try {
    await initPromise;
    resolveInit();
  } catch (error) {
    rejectInit(error);
    throw error;
  } finally {
    inFlightAccountInits.delete(account.id);
  }
}

// ─── Standby Validation ──────────────────────────────────────────────────────

/**
 * Validate that an account can log in without keeping the browser open.
 * Opens browser, checks session, logs in if needed, then closes browser.
 * This is much lighter than full initPlaywrightForAccount (no header capture).
 */
export async function validateAccountLogin(
  rawAccount: QwenAccount,
  headless = true,
  browserType: BrowserType = "chromium",
): Promise<boolean> {
  const account = await resolveAccountCredentials(rawAccount);
  if (accountPages.has(account.id)) {
    // Already initialized, no need to validate
    return true;
  }

  const release = await acquireAccountMutex(
    account.id,
    `validate:${account.id.substring(0, 12)}`,
  );
  try {
    if (accountPages.has(account.id)) return true;
    const profilePath = getAccountProfilePath(account.id);
    const fingerprint = getFingerprintProfile(account.id);
    const { engine, channel } = resolveBrowserEngine(browserType);
    const launchOptions = {
      headless,
      channel,
      userAgent: fingerprint.userAgent,
      locale: fingerprint.locale,
      timezoneId: fingerprint.timezoneId,
      viewport: fingerprint.viewport,
      screen: fingerprint.viewport,
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      colorScheme: "light" as const,
      extraHTTPHeaders: {
        "sec-ch-ua": fingerprint.secChUa,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
      },
      ignoreDefaultArgs: ["--enable-automation", "--enable-blink-features"],
      args: await buildLaunchArgsWithDns(fingerprint.viewport),
    };

    let acctContext: BrowserContext;
    try {
      acctContext = await withTimeout(
        engine.launchPersistentContext(profilePath, launchOptions),
        30_000,
        `O navegador não iniciou em 30s para a conta ${maskEmail(account.email)}. Se o QwenProxy estiver rodando em outro terminal, feche-o antes de executar este comando.`,
      );
    } catch (launchErr: any) {
      if (launchErr?.message?.includes("Executable doesn't exist")) {
        autoInstallPlaywrightChromium();
        acctContext = await withTimeout(
          engine.launchPersistentContext(profilePath, launchOptions),
          30_000,
          `O navegador não iniciou em 30s para a conta ${maskEmail(account.email)}.`,
        );
      } else {
        throw launchErr;
      }
    }

    try {
      await acctContext.addInitScript(getStealthScript(fingerprint));

      // If native profile cookies are empty but a backup storage_state.json exists, restore cookies
      const storageState = loadStorageState(account.id);
      if (storageState) {
        try {
          const raw = fs.readFileSync(storageState, "utf8");
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            const currentCookies = await acctContext.cookies();
            if (currentCookies.length === 0) {
              await acctContext.addCookies(parsed.cookies).catch(() => {});
            }
          }
        } catch {}
      }

      const existingPages = acctContext.pages().filter((p) => !p.isClosed());
      const acctPage =
        existingPages.find((p) => p.url().startsWith(qwenOrigin())) ??
        existingPages[0] ??
        (await acctContext.newPage());
      // Check if already logged in via cookies
      const cookies = await acctContext.cookies();
      const hasAuthCookie = cookies.some(
        (c) =>
          c.name.toLowerCase().includes("token") ||
          c.name.toLowerCase().includes("session"),
      );

      let loggedIn = false;

      if (!hasAuthCookie && account.email && account.password) {
        // Need to register page temporarily for login functions
        accountPages.set(account.id, acctPage);
        try {
          loggedIn = await loginToQwen(account.id, account.email, account.password);
        } finally {
          accountPages.delete(account.id);
        }
      } else {
        // Validate session by navigating to chat page and probing actual login/guest state
        try {
          await acctPage.goto(qwenUrl("/"), {
            waitUntil: "domcontentloaded",
            timeout: config.timeouts.navigation,
          });
          await sleep(1500);
          const currentUrl = acctPage.url();
          const isAuthUrl = currentUrl.includes("/auth") || currentUrl.includes("/login");
          loggedIn = !isAuthUrl && (await isPageLoggedIn(acctPage, 6000));
          if (!loggedIn) {
            accountPages.set(account.id, acctPage);
            try {
              const refreshRes = await refreshAccountToken(account.id).catch(() => ({ success: false }));
              if (refreshRes.success) {
                await acctPage.goto(qwenUrl("/"), {
                  waitUntil: "domcontentloaded",
                  timeout: config.timeouts.navigation,
                });
                await sleep(1500);
                const refreshedUrl = acctPage.url();
                loggedIn =
                  !refreshedUrl.includes("/auth") &&
                  !refreshedUrl.includes("/login") &&
                  (await isPageLoggedIn(acctPage, 6000));
              }
              if (!loggedIn && account.email && account.password) {
                loggedIn = await loginToQwen(account.id, account.email, account.password);
              }
            } finally {
              accountPages.delete(account.id);
            }
          }
        } catch {
          loggedIn = false;
        }
      }

      return loggedIn;
    } finally {
      // Always close browser after validation
      await closePlaywrightContextBestEffort(account.id, acctContext);
      cleanupPlaywrightAccountState(account.id);
    }
  } finally {
    release();
  }
}

// ─── Passwordless Email OTP Login ──────────────────────────────────────────

export interface OtpStartResult {
  success: boolean;
  sessionId?: string;
  error?: string;
}

export interface OtpVerifyResult {
  success: boolean;
  error?: string;
  account?: QwenAccount;
}

interface ActiveOtpSession {
  sessionId: string;
  accountId: string;
  email: string;
  context: BrowserContext;
  page: Page;
  fingerprint: FingerprintProfile;
  createdAt: number;
  timer: NodeJS.Timeout;
}

const activeOtpSessions = new Map<string, ActiveOtpSession>();
const mockOtpSessions = new Map<string, string>();

/**
 * Initiates passwordless email OTP login:
 * Launches an account Playwright context, visits /auth?mode=register,
 * and requests a 6-digit verification code from auth.qwen.ai.
 */
export async function startEmailOtpLogin(
  email: string,
  options: {
    headless?: boolean;
    browserType?: BrowserType;
  } = {},
): Promise<OtpStartResult> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return { success: false, error: "Formato de e-mail inválido" };
  }

  const { listAccounts } = await import("../core/accounts.ts");
  if (listAccounts().some((a) => a.email.toLowerCase() === normalizedEmail)) {
    return {
      success: false,
      error: `Uma conta com o e-mail "${normalizedEmail}" já está cadastrada.`,
    };
  }

  if (process.env.TEST_MOCK_QWEN_AUTH === "true" && process.env.NODE_ENV !== "production") {
    const mockSessionId = "mock-otp-" + Date.now();
    mockOtpSessions.set(mockSessionId, normalizedEmail);
    return { success: true, sessionId: mockSessionId };
  }

  const accountId = crypto.randomUUID();
  const sessionId = accountId;

  const profilePath = getAccountProfilePath(accountId);
  const fingerprint = getFingerprintProfile(accountId);
  const browserType = options.browserType ?? config.playwright.browser;
  const { engine, channel } = resolveBrowserEngine(browserType);
  const headless = options.headless ?? config.playwright.headless;

  const launchOptions = {
    headless,
    channel,
    userAgent: fingerprint.userAgent,
    locale: fingerprint.locale,
    timezoneId: fingerprint.timezoneId,
    viewport: fingerprint.viewport,
    screen: fingerprint.viewport,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    colorScheme: "light" as const,
    extraHTTPHeaders: {
      "sec-ch-ua": fingerprint.secChUa,
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
    },
    ignoreDefaultArgs: ["--enable-automation", "--enable-blink-features"],
    args: await buildLaunchArgsWithDns(fingerprint.viewport),
  };

  let acctContext: BrowserContext;
  try {
    acctContext = await withTimeout(
      engine.launchPersistentContext(profilePath, launchOptions),
      30_000,
      `O navegador não iniciou em 30s para a conta ${maskEmail(normalizedEmail)}.`,
    );
  } catch (launchErr: any) {
    if (launchErr?.message?.includes("Executable doesn't exist")) {
      autoInstallPlaywrightChromium();
      acctContext = await withTimeout(
        engine.launchPersistentContext(profilePath, launchOptions),
        30_000,
        `O navegador não iniciou em 30s para a conta ${maskEmail(normalizedEmail)}.`,
      );
    } else {
      return { success: false, error: launchErr?.message || String(launchErr) };
    }
  }

  try {
    await acctContext.addInitScript(getStealthScript(fingerprint));

    const existingPages = acctContext.pages().filter((p) => !p.isClosed());
    const acctPage =
      existingPages.find((p) => p.url().startsWith(qwenOrigin())) ??
      existingPages[0] ??
      (await acctContext.newPage());

    await acctPage.goto(qwenUrl("/auth?mode=register"), {
      waitUntil: "domcontentloaded",
      timeout: Math.min(config.timeouts.navigation, 20_000),
    }).catch(() => {});
    await sleep(1000);

    await clearVisibleChallenge(acctPage);

    const requestId = crypto.randomUUID();
    const evalRes: any = await acctPage.evaluate(
      async ({ email, requestId, version, timezone }) => {
        try {
          const response = await fetch("https://auth.qwen.ai/api/v2/auths/otp/email/request", {
            method: "POST",
            credentials: "include",
            headers: {
              accept: "application/json, text/plain, */*",
              "content-type": "application/json",
              source: "web",
              version,
              "x-request-origin": "https://chat.qwen.ai",
              timezone,
              "x-request-id": requestId,
            },
            body: JSON.stringify({
              identifier: email,
              accept_terms: true,
              language: "pt-BR",
            }),
          });
          const json = await response.json().catch(() => null);
          return { ok: response.ok, status: response.status, data: json };
        } catch (e: any) {
          return { ok: false, error: e.message };
        }
      },
      {
        email: normalizedEmail,
        requestId,
        version: getQwenWebVersion(),
        timezone: formatAsciiTimezone(),
      },
    ).catch((err: any) => ({ ok: false, error: err?.message || String(err) }));

    if (!evalRes.ok || evalRes.data?.success !== true) {
      const errorMsg =
        evalRes.data?.data?.details ||
        evalRes.data?.data?.message ||
        evalRes.data?.message ||
        evalRes.error ||
        "Falha ao solicitar código de verificação";
      await closePlaywrightContextBestEffort(accountId, acctContext).catch(() => {});
      cleanupPlaywrightAccountState(accountId);
      return { success: false, error: errorMsg };
    }

    const timer = setTimeout(async () => {
      activeOtpSessions.delete(sessionId);
      await closePlaywrightContextBestEffort(accountId, acctContext).catch(() => {});
      cleanupPlaywrightAccountState(accountId);
    }, 5 * 60 * 1000);
    timer.unref?.();

    activeOtpSessions.set(sessionId, {
      sessionId,
      accountId,
      email: normalizedEmail,
      context: acctContext,
      page: acctPage,
      fingerprint,
      createdAt: Date.now(),
      timer,
    });

    return { success: true, sessionId };
  } catch (err: any) {
    await closePlaywrightContextBestEffort(accountId, acctContext).catch(() => {});
    cleanupPlaywrightAccountState(accountId);
    return { success: false, error: err?.message || String(err) };
  }
}

/**
 * Verifies email OTP code, captures access/refresh tokens, stores the authenticated
 * session in SQLite, and registers the account.
 */
export async function verifyEmailOtpLogin(
  sessionId: string,
  code: string,
): Promise<OtpVerifyResult> {
  const cleanCode = code.trim();
  if (!cleanCode) {
    return { success: false, error: "Código de verificação é obrigatório" };
  }

  if (process.env.TEST_MOCK_QWEN_AUTH === "true" && process.env.NODE_ENV !== "production") {
    const mockEmail = mockOtpSessions.get(sessionId);
    if (!mockEmail) {
      return { success: false, error: "Sessão OTP inválida ou expirada" };
    }
    if (cleanCode === "000000") {
      return { success: false, error: "Código de verificação incorreto ou expirado" };
    }
    const { addAccount } = await import("../core/accounts.ts");
    const mockAccId = "mock-otp-acc-" + Date.now();
    const newAccount = addAccount(mockEmail, "", mockAccId);
    mockOtpSessions.delete(sessionId);
    return { success: true, account: newAccount };
  }

  const session = activeOtpSessions.get(sessionId);
  if (!session) {
    return { success: false, error: "Sessão OTP expirada ou não encontrada. Solicite um novo código." };
  }
  if (session.page.isClosed()) {
    activeOtpSessions.delete(sessionId);
    return { success: false, error: "Navegador foi fechado. Solicite um novo código." };
  }

  const requestId = crypto.randomUUID();
  const evalRes: any = await session.page.evaluate(
    async ({ email, code, requestId, version, timezone }) => {
      try {
        const response = await fetch("https://auth.qwen.ai/api/v2/auths/otp/email/verify", {
          method: "POST",
          credentials: "include",
          headers: {
            accept: "application/json, text/plain, */*",
            "content-type": "application/json",
            source: "web",
            version,
            "x-request-origin": "https://chat.qwen.ai",
            timezone,
            "x-request-id": requestId,
          },
          body: JSON.stringify({
            identifier: email,
            code,
            name: null,
          }),
        });
        const json = await response.json().catch(() => null);
        return { ok: response.ok, status: response.status, data: json };
      } catch (e: any) {
        return { ok: false, error: e.message };
      }
    },
    {
      email: session.email,
      code: cleanCode,
      requestId,
      version: getQwenWebVersion(),
      timezone: formatAsciiTimezone(),
    },
  ).catch((err: any) => ({ ok: false, error: err?.message || String(err) }));

  if (!evalRes.ok || evalRes.data?.success !== true || !evalRes.data?.data) {
    const errorMsg =
      evalRes.data?.data?.details ||
      evalRes.data?.data?.message ||
      evalRes.data?.message ||
      evalRes.error ||
      "Código de verificação incorreto ou expirado";
    return { success: false, error: errorMsg };
  }

  const resData = evalRes.data.data;
  const accessToken = resData.access_token || resData.token;
  const refreshToken = resData.refresh_token;
  const userId = resData.id;

  try {
    await session.page.evaluate(({ token, rTok }) => {
      try {
        localStorage.setItem("token", token);
        localStorage.setItem("access_token", token);
        if (rTok) localStorage.setItem("refresh_token", rTok);
        document.cookie = `token=${encodeURIComponent(token)}; path=/; domain=.qwen.ai; max-age=31536000`;
      } catch {}
    }, { token: accessToken, rTok: refreshToken });

    await session.context.addCookies([
      {
        name: "token",
        value: accessToken,
        domain: ".qwen.ai",
        path: "/",
        expires: Math.floor(Date.now() / 1000) + 31536000,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
      },
    ]);

    await session.page.goto(qwenUrl("/"), {
      waitUntil: "domcontentloaded",
      timeout: Math.min(config.timeouts.navigation, 15_000),
    }).catch(() => {});
    await sleep(1000);

    await session.page.evaluate(({ token, rTok }) => {
      try {
        localStorage.setItem("token", token);
        localStorage.setItem("access_token", token);
        if (rTok) localStorage.setItem("refresh_token", rTok);
        document.cookie = `token=${encodeURIComponent(token)}; path=/; domain=.qwen.ai; max-age=31536000`;
      } catch {}
    }, { token: accessToken, rTok: refreshToken }).catch(() => {});

    await saveStorageState(session.context, session.accountId);

    const liveCookies = await session.context.cookies().catch(() => []);
    const serializedCookies =
      liveCookies.length > 0
        ? liveCookies.map((c) => `${c.name}=${c.value}`).join("; ")
        : `token=${accessToken}`;

    const { saveAuthSession } = await import("../core/database.ts");
    const { parseJwtExpiry } = await import("../utils/jwt.ts");
    const exp = parseJwtExpiry(accessToken);
    saveAuthSession(session.accountId, {
      cookie: serializedCookies,
      userAgent: session.fingerprint.userAgent,
      bxV: getQwenBxVersion(),
      version: getQwenWebVersion(),
      userId: userId || undefined,
      tokenExpiresAt: exp || undefined,
      refreshToken: refreshToken || undefined,
      capturedAt: Date.now(),
    });

    const { addAccount } = await import("../core/accounts.ts");
    const newAccount = addAccount(session.email, "", session.accountId);

    clearTimeout(session.timer);
    activeOtpSessions.delete(sessionId);
    await closePlaywrightContextBestEffort(session.accountId, session.context).catch(() => {});
    cleanupPlaywrightAccountState(session.accountId);

    return { success: true, account: newAccount };
  } catch (err: any) {
    clearTimeout(session.timer);
    activeOtpSessions.delete(sessionId);
    await closePlaywrightContextBestEffort(session.accountId, session.context).catch(() => {});
    cleanupPlaywrightAccountState(session.accountId);
    return { success: false, error: err?.message || String(err) };
  }
}

/**
 * Cancels an in-progress email OTP session and cleans up resources.
 */
export async function cancelEmailOtpLogin(sessionId: string): Promise<void> {
  if (process.env.TEST_MOCK_QWEN_AUTH === "true" && process.env.NODE_ENV !== "production") {
    mockOtpSessions.delete(sessionId);
    return;
  }
  const session = activeOtpSessions.get(sessionId);
  if (!session) return;
  clearTimeout(session.timer);
  activeOtpSessions.delete(sessionId);
  await closePlaywrightContextBestEffort(session.accountId, session.context).catch(() => {});
  cleanupPlaywrightAccountState(session.accountId);
  const { wipeAccountSessionFiles } = await import("../core/accounts.ts");
  wipeAccountSessionFiles(session.accountId);
}

export interface LoginAttemptResult {
  success: boolean;
  permanentFailure?: boolean;
  reason?: string;
  token?: string;
  refreshToken?: string;
}

export function classifyQwenAuthError(
  code?: string,
  details?: string,
): { isPermanent: boolean; reason: string } {
  const c = (code || "").trim().toLowerCase();
  const d = (details || "").trim().toLowerCase();
  const combined = `${c} ${d}`;

  if (
    combined.includes("frozen") ||
    combined.includes("blocked") ||
    combined.includes("suspend") ||
    combined.includes("bloquead")
  ) {
    return {
      isPermanent: true,
      reason: `Conta bloqueada ou suspensa (${details || code || "AccountSuspended"})`,
    };
  }

  if (
    combined.includes("password") ||
    combined.includes("senha") ||
    combined.includes("credential")
  ) {
    return {
      isPermanent: true,
      reason: `Senha incorreta (${details || code || "PasswordError"})`,
    };
  }

  if (
    combined.includes("user") ||
    combined.includes("email") ||
    combined.includes("account") ||
    combined.includes("not exist") ||
    combined.includes("not found") ||
    combined.includes("not registered") ||
    combined.includes("não encontrado") ||
    combined.includes("não existe")
  ) {
    return {
      isPermanent: true,
      reason: `E-mail/usuário não encontrado (${details || code || "UserNotExist"})`,
    };
  }

  return {
    isPermanent: false,
    reason: details || code || "Falha desconhecida no login",
  };
}

async function loginToQwen(
  accountId: string,
  email: string,
  password: string,
): Promise<boolean> {
  if (!password || password === "***") {
    try {
      const { getAccountCredentials } = await import("../core/accounts.ts");
      const creds = getAccountCredentials(accountId);
      if (creds && creds.password && creds.password !== "***") {
        password = creds.password;
      } else {
        console.error(
          `❌ [Playwright] Cannot login for ${maskEmail(email)}: password is masked ('***') and real credentials not found in store`,
        );
        return false;
      }
    } catch {
      return false;
    }
  }
  const page = accountPages.get(accountId);
  if (!page) return false;

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) {
      console.warn(
        `⚠️  [Playwright] Login aborted: page was closed for ${maskEmail(email)}`,
      );
      return false;
    }

    // Try API login first
    const apiResult = await loginViaApi(page, email, password, accountId);
    if (apiResult.success) {
      cookieCaches.delete(accountId);
      await saveStorageState(page.context(), accountId);
      try {
        const liveCookies = await page.context().cookies();
        const tokenCookie = liveCookies.find((c) => c.name === "token");
        if (tokenCookie) {
          const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
          const cache = getHeaderCache(accountId);
          cache.headers.cookie = cookieStr;
          cache.lastRefresh = Date.now();
          if (hasRequiredQwenHeaders(cache.headers)) {
            markAccountHeadersReady(accountId);
          }
          const { saveAuthSession } = await import("../core/database.ts");
          const exp = parseJwtExpiry(tokenCookie.value);
          saveAuthSession(accountId, {
            cookie: cookieStr,
            userAgent:
              cache.headers["user-agent"] ||
              getFingerprintProfile(accountId).userAgent ||
              "",
            bxV: cache.headers["bx-v"] || getQwenBxVersion(),
            bxUa: cache.headers["bx-ua"] || "",
            bxUmidtoken: cache.headers["bx-umidtoken"] || "",
            secChUa: cache.headers["sec-ch-ua"] || undefined,
            secChUaMobile: cache.headers["sec-ch-ua-mobile"] || undefined,
            secChUaPlatform: cache.headers["sec-ch-ua-platform"] || undefined,
            version: cache.headers["version"] || undefined,
            tokenExpiresAt: exp || undefined,
            refreshToken: apiResult.refreshToken,
            capturedAt: Date.now(),
          });
        }
      } catch {}
      return true;
    }

    if (apiResult.permanentFailure) {
      console.error(
        `❌ [Playwright] Falha irrecuperável de autenticação para ${maskEmail(email)}: ${apiResult.reason}`,
      );
      markAccountRateLimited(
        accountId,
        24 * 3600 * 1000,
        `AuthPermanentFailure: ${apiResult.reason}`,
      );
      return false;
    }

    // Fallback to UI login
    const uiResult = await loginViaUi(page, email, password);
    if (uiResult.success) {
      cookieCaches.delete(accountId);
      try {
        let liveCookies = await page.context().cookies();
        let tokenCookie = liveCookies.find((c) => c.name === "token");
        if (!tokenCookie) {
          const lsTok =
            uiResult.token ||
            (await page.evaluate(() => (localStorage.getItem("token") || "").trim()).catch(() => ""));
          if (lsTok) {
            await page.context().addCookies([
              {
                name: "token",
                value: lsTok,
                domain: ".qwen.ai",
                path: "/",
                expires: Math.floor(Date.now() / 1000) + 31536000,
                httpOnly: false,
                secure: true,
                sameSite: "Lax",
              },
            ]).catch(() => {});
            liveCookies = await page.context().cookies();
            tokenCookie = liveCookies.find((c) => c.name === "token");
          }
        }
        await saveStorageState(page.context(), accountId);
        if (tokenCookie) {
          const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
          const cache = getHeaderCache(accountId);
          cache.headers.cookie = cookieStr;
          cache.lastRefresh = Date.now();
          if (hasRequiredQwenHeaders(cache.headers)) {
            markAccountHeadersReady(accountId);
          }
          const { saveAuthSession } = await import("../core/database.ts");
          const exp = parseJwtExpiry(tokenCookie.value);
          let rTok =
            uiResult.refreshToken ||
            liveCookies.find((c) => c.name === "refresh_token")?.value;
          if (!rTok) {
            try {
              rTok = (await page.evaluate(() => localStorage.getItem("refresh_token") || "")) || undefined;
            } catch {}
          }
          saveAuthSession(accountId, {
            cookie: cookieStr,
            userAgent:
              cache.headers["user-agent"] ||
              getFingerprintProfile(accountId).userAgent ||
              "",
            bxV: cache.headers["bx-v"] || getQwenBxVersion(),
            bxUa: cache.headers["bx-ua"] || "",
            bxUmidtoken: cache.headers["bx-umidtoken"] || "",
            secChUa: cache.headers["sec-ch-ua"] || undefined,
            secChUaMobile: cache.headers["sec-ch-ua-mobile"] || undefined,
            secChUaPlatform: cache.headers["sec-ch-ua-platform"] || undefined,
            version: cache.headers["version"] || undefined,
            tokenExpiresAt: exp || undefined,
            refreshToken: rTok,
            capturedAt: Date.now(),
          });
        }
      } catch {}
      return true;
    }

    if (uiResult.permanentFailure) {
      console.error(
        `❌ [Playwright] Falha irrecuperável de autenticação para ${maskEmail(email)}: ${uiResult.reason}`,
      );
      markAccountRateLimited(
        accountId,
        24 * 3600 * 1000,
        `AuthPermanentFailure: ${uiResult.reason}`,
      );
      return false;
    }

    if (attempt < maxAttempts) {
      const backoffMs = attempt * 5_000;
      const failReason = uiResult.reason || apiResult.reason || "falha temporária";
      console.warn(
        `⚠️  [Playwright] Login attempt ${attempt}/${maxAttempts} failed for ${maskEmail(email)} (${failReason}), retrying in ${backoffMs / 1000}s`,
      );
      await sleep(backoffMs);
    }

    if (page.isClosed()) {
      console.warn(
        `⚠️  [Playwright] Login aborted: page was closed for ${maskEmail(email)}`,
      );
      return false;
    }
  }

  if (page.isClosed()) {
    console.warn(
      `⚠️  [Playwright] Login aborted: page was closed for ${maskEmail(email)}`,
    );
    return false;
  }

  console.error(
    `❌ [Playwright] All login methods failed for ${maskEmail(email)}`,
  );
  markAccountRateLimited(
    accountId,
    300 * 1000,
    "AuthFailed: All login methods exhausted",
  );
  return false;
}

async function loginViaApi(
  page: Page,
  email: string,
  password: string,
  accountId?: string,
): Promise<LoginAttemptResult> {
  try {
    const hashedPassword = crypto
      .createHash("sha256")
      .update(password)
      .digest("hex");

    // Ensure the page is loaded at /auth so that same-site/CORS credentials and Baxia WAF headers are active
    if (!page.url().includes("/auth")) {
      await page.goto(qwenUrl("/auth"), {
        waitUntil: "domcontentloaded",
        timeout: config.timeouts.navigation,
      }).catch(() => {});
      await sleep(1000);
    }

    const { getValidAuthSession, getDatabase } = await import("../core/database.ts");
    const cache = accountId ? getHeaderCache(accountId) : undefined;
    const session = accountId ? getValidAuthSession(accountId) : undefined;
    let storedBxUa = cache?.headers?.["bx-ua"] || session?.bxUa || "";
    let storedBxUmid = cache?.headers?.["bx-umidtoken"] || session?.bxUmidtoken || "";
    const storedBxV = cache?.headers?.["bx-v"] || session?.bxV || getQwenBxVersion();

    if (!storedBxUa || !storedBxUmid) {
      try {
        const db = getDatabase();
        const row = db
          .prepare(
            "SELECT bx_ua, bx_umidtoken FROM qwen_auth_sessions WHERE bx_ua IS NOT NULL AND bx_ua != '' ORDER BY captured_at DESC LIMIT 1",
          )
          .get() as any;
        if (row?.bx_ua) {
          if (!storedBxUa) storedBxUa = row.bx_ua;
          if (!storedBxUmid && row.bx_umidtoken) storedBxUmid = row.bx_umidtoken;
        }
      } catch {}
    }

    const signinUrl = "https://auth.qwen.ai/api/v2/auths/signin";
    const requestId = crypto.randomUUID();
    const webVersion = getQwenWebVersion();

    const evalPromise = page
      .evaluate(
        async ({ email, password, signinUrl, requestId, tz, version, storedBxUa, storedBxUmid, storedBxV }) => {
          try {
            const win = window as any;
            const pageBxUa = win.baxiaCommon?.getUA?.() || win.AWSC?.uab?.getUA?.() || "";
            const pageBxUmid = win.baxiaCommon?.getUmidToken?.() || win.AWSC?.umid?.getToken?.() || "";
            const effectiveBxUa = pageBxUa || storedBxUa || undefined;
            const effectiveBxUmid = pageBxUmid || storedBxUmid || undefined;

            const response = await fetch(signinUrl, {
              method: "POST",
              signal: AbortSignal.timeout(15_000),
              credentials: "include",
              headers: {
                accept: "application/json, text/plain, */*",
                "content-type": "application/json",
                source: "web",
                version,
                "x-request-origin": "https://chat.qwen.ai",
                timezone: tz,
                "x-request-id": requestId,
                ...(effectiveBxUa ? { "bx-ua": effectiveBxUa } : {}),
                ...(effectiveBxUmid ? { "bx-umidtoken": effectiveBxUmid } : {}),
                ...(storedBxV ? { "bx-v": storedBxV } : {}),
              },
              body: JSON.stringify({ email, password }),
            });
            const json = await response.json().catch(() => null);
            return { ok: response.ok, status: response.status, data: json };
          } catch (e: any) {
            return { ok: false, error: e.message };
          }
        },
        {
          email,
          password: hashedPassword,
          signinUrl,
          requestId,
          tz: formatAsciiTimezone(),
          version: webVersion,
          storedBxUa,
          storedBxUmid,
          storedBxV,
        },
      )
      .catch(() => null);
    // Outer race guard: the in-page fetch has its own AbortSignal, but if the
    // evaluate itself stalls (hung renderer/WAF-held page), login must still
    // unwind instead of parking the account init forever.
    let signinGuardTimer: ReturnType<typeof setTimeout> | undefined;
    const evalRes = await Promise.race([
      evalPromise,
      new Promise<null>((resolve) => {
        signinGuardTimer = setTimeout(() => resolve(null), 35_000);
      }),
    ]).finally(() => {
      if (signinGuardTimer) clearTimeout(signinGuardTimer);
    });

    let data: any = evalRes?.data;
    let signinSuccess = Boolean(
      data &&
      (data.success === true ||
        data.token ||
        data.data?.access_token ||
        data.data?.token),
    );

    // Fallback to legacy chat.qwen.ai endpoint if auth.qwen.ai did not succeed
    if (!signinSuccess && !data?.data?.code) {
      const fallbackUrl = qwenUrl("/api/v2/auths/signin");
      const fallbackPromise = page
        .evaluate(
          async ({ email, password, fallbackUrl, requestId, tz, version, storedBxUa, storedBxUmid, storedBxV }) => {
            try {
              const win = window as any;
              const pageBxUa = win.baxiaCommon?.getUA?.() || win.AWSC?.uab?.getUA?.() || "";
              const pageBxUmid = win.baxiaCommon?.getUmidToken?.() || win.AWSC?.umid?.getToken?.() || "";
              const effectiveBxUa = pageBxUa || storedBxUa || undefined;
              const effectiveBxUmid = pageBxUmid || storedBxUmid || undefined;

              const response = await fetch(fallbackUrl, {
                method: "POST",
                signal: AbortSignal.timeout(10_000),
                credentials: "include",
                headers: {
                  accept: "application/json, text/plain, */*",
                  "content-type": "application/json",
                  source: "web",
                  version,
                  timezone: tz,
                  "x-request-id": requestId,
                  ...(effectiveBxUa ? { "bx-ua": effectiveBxUa } : {}),
                  ...(effectiveBxUmid ? { "bx-umidtoken": effectiveBxUmid } : {}),
                  ...(storedBxV ? { "bx-v": storedBxV } : {}),
                },
                body: JSON.stringify({ email, password }),
              });
              const json = await response.json().catch(() => null);
              return { ok: response.ok, status: response.status, data: json };
            } catch (e: any) {
              return { ok: false, error: e.message };
            }
          },
          {
            email,
            password: hashedPassword,
            fallbackUrl,
            requestId,
            tz: formatAsciiTimezone(),
            version: webVersion,
            storedBxUa,
            storedBxUmid,
            storedBxV,
          },
        )
        .catch(() => null);
      let fallbackGuardTimer: ReturnType<typeof setTimeout> | undefined;
      const fallbackRes = await Promise.race([
        fallbackPromise,
        new Promise<null>((resolve) => {
          fallbackGuardTimer = setTimeout(() => resolve(null), 25_000);
        }),
      ]).finally(() => {
        if (fallbackGuardTimer) clearTimeout(fallbackGuardTimer);
      });

      if (fallbackRes?.data) {
        data = fallbackRes.data;
        signinSuccess = Boolean(
          data &&
          (data.success === true ||
            data.token ||
            data.data?.access_token ||
            data.data?.token),
        );
      }
    }

    if (data?.success === false) {
      const code = data?.data?.code || data?.code;
      const details = data?.data?.details || data?.details || data?.message;
      const classified = classifyQwenAuthError(code, details);
      return {
        success: false,
        permanentFailure: classified.isPermanent,
        reason: classified.reason,
      };
    }

    if (signinSuccess) {
      let token =
        data?.data?.access_token ||
        data?.data?.token ||
        data?.access_token ||
        data?.token;
      let refreshToken =
        data?.data?.refresh_token || data?.refresh_token;

      if (token) {
        // /api/v2/auths/signin returns a short-lived kid:"legacy" JWT that
        // chat.qwen.ai/api/v2/* can reject until /api/v2/auths/refresh upgrades it.
        // Upgrade once on /auth before navigating so / loads fully authenticated in 1 hop.
        try {
          const upgraded = await page
            .evaluate(
              async ({ tok, tz, version }) => {
                try {
                  const r = await fetch("https://auth.qwen.ai/api/v2/auths/refresh", {
                    method: "POST",
                    credentials: "include",
                    signal: AbortSignal.timeout(6_000),
                    headers: {
                      accept: "application/json, text/plain, */*",
                      "content-type": "application/json",
                      source: "web",
                      version,
                      "x-request-origin": "https://chat.qwen.ai",
                      timezone: tz,
                      Authorization: `Bearer ${tok}`,
                    },
                  });
                  const j: any = await r.json().catch(() => null);
                  const nextTok = j?.data?.access_token || j?.data?.token || j?.access_token || j?.token;
                  const nextRTok = j?.data?.refresh_token || j?.refresh_token;
                  return nextTok ? { token: nextTok, refreshToken: nextRTok } : null;
                } catch {
                  return null;
                }
              },
              { tok: token, tz: formatAsciiTimezone(), version: webVersion },
            )
            .catch(() => null);
          if (upgraded?.token) {
            token = upgraded.token;
            if (upgraded.refreshToken) refreshToken = upgraded.refreshToken;
          }
        } catch {}

        try {
          await page.context().addCookies([
            {
              name: "token",
              value: token,
              domain: ".qwen.ai",
              path: "/",
              expires: Math.floor(Date.now() / 1000) + 31536000,
              httpOnly: false,
              secure: true,
              sameSite: "Lax",
            },
          ]);
        } catch {}
      }

      await page
        .goto(qwenUrl("/"), {
          waitUntil: "domcontentloaded",
          timeout: config.timeouts.navigation,
        })
        .catch(() => {});

      if (token) {
        await page
          .evaluate(
            ({ tok, rTok }) => {
              try {
                localStorage.removeItem("qwen_token_logged_out_marker");
                localStorage.setItem("token", tok);
                localStorage.setItem("access_token", tok);
                if (rTok) localStorage.setItem("refresh_token", rTok);
                document.cookie = `token=${encodeURIComponent(tok)}; path=/; domain=.qwen.ai; max-age=31536000`;
              } catch {}
            },
            { tok: token, rTok: refreshToken },
          )
          .catch(() => {});
        await sleep(1500);
        if (!(await isPageLoggedIn(page, 6000).catch(() => false))) {
          await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
          await sleep(1500);
        }
        return { success: true, token, refreshToken };
      }
    }

    return {
      success: false,
      reason: "API signin não confirmou sessão autenticada",
    };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (page && !page.isClosed()) {
      try {
        await sleep(1500);
        if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000))) {
          return { success: true };
        }
      } catch {}
    }
    console.warn(`⚠️  [Playwright] API login error: ${errMsg}`);
    return { success: false, reason: errMsg };
  }
}

async function loginViaUi(
  page: Page,
  email: string,
  password: string,
): Promise<LoginAttemptResult> {
  try {
    // 0. If the page is ALREADY logged in, avoid touching /auth altogether!
    if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 2000).catch(() => false))) {
      return { success: true };
    }

    try {
      await page.goto(qwenUrl("/auth"), {
        waitUntil: "domcontentloaded",
        timeout: Math.min(config.timeouts.navigation, 15_000),
      });
      await sleep(1000);
    } catch (gotoErr: any) {
      // If navigation was aborted because the page redirected to / (because already logged in):
      if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000).catch(() => false))) {
        return { success: true };
      }
    }

    // Check if redirect occurred after navigation
    if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000).catch(() => false))) {
      return { success: true };
    }

    // A WAF jigsaw can render before the form is usable. Clear it first so the
    // email/password fields are not covered and the submit is not rejected.
    if (config.captcha.enabled) {
      await solveVisibleCaptcha(page, {
        waitForMs: 1_500,
        maxAttempts: config.captcha.maxAttempts,
        retryDelayMs: config.captcha.retryDelayMs,
        settleMs: config.captcha.settleMs,
        sliderTimeoutMs: config.captcha.sliderTimeoutMs,
      }).catch(() => false);
    }

    // Wait for email input
    const emailSelector = [
      'input[type="email"]',
      'input[name="email"]',
      'input[autocomplete="email"]',
      'input[placeholder*="Email" i]',
      'input[placeholder*="email" i]',
    ].join(", ");
    try {
      await page.waitForSelector(emailSelector, {
        timeout: Math.min(config.timeouts.page, 5_000),
      });
    } catch {
      if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000))) {
        return { success: true };
      }
      if (!page.url().includes("/auth")) return { success: true };
      const pageBlocked = await page
        .evaluate(() => {
          const text = (document.body?.innerText || "").toLowerCase();
          return (
            text.includes("405") ||
            text.includes("security threat") ||
            text.includes("access denied") ||
            text.includes("request blocked")
          );
        })
        .catch(() => false);
      if (pageBlocked) {
        console.warn(
          `🚫 [Playwright] Auth page blocked by anti-bot WAF on ${page.url()}`,
        );
        return {
          success: false,
          reason: "Página de autenticação bloqueada pelo WAF anti-bot (405/blocked)",
        };
      }
      console.warn(
        `⚠️  [Playwright] Email input not found on ${page.url()} (possible captcha or anti-bot challenge)`,
      );
      return { success: false, reason: "Campo de e-mail não encontrado (possível captcha)" };
    }

    // In Qwen Web, if the page opens on the default email OTP panel, click "Log in with a password"
    // (supporting English, Portuguese, Spanish, Chinese) to reveal the standard email + password form.
    await clearVisibleChallenge(page);

    const isPasswordInputPresent = async () => {
      return (await page.locator('input[type="password"], input[name="password"]').count().catch(() => 0)) > 0;
    };

    const revealPasswordMode = async () => {
      // If already on /forget, navigate back to /auth
      if (page.url().includes("/forget")) {
        await page.goto(qwenUrl("/auth"), { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
        await sleep(1000);
      }

      // If password input is already in DOM, do NOT click any switch buttons!
      if (await isPasswordInputPresent()) return;

      const passwordSwitchRegex =
        /(?:log\s*in\s*with\s*(?:a\s*)?password|fazer\s*login\s*com\s*senha|entrar\s*com\s*(?:uma\s*)?senha|iniciar\s*sesi[oó]n\s*con\s*contrase[nñ]a|密码登录)/i;
      const excludedRegex = /(?:esqueci|forgot|olvid|reset|recover)/i;

      // 1. Playwright locator with multilingual matching covering button, a, span, div, p
      const switchLocator = page
        .locator("button, a, span, div, p, [role='button']")
        .filter({
          hasText: passwordSwitchRegex,
        })
        .filter({
          hasNotText: excludedRegex,
        })
        .first();

      if (await switchLocator.isVisible({ timeout: 1500 }).catch(() => false)) {
        await switchLocator.click({ timeout: 2000 }).catch(() => {});
        await sleep(500);
      }

      if (await isPasswordInputPresent()) return;

      // 2. In-page evaluate fail-safe to trigger direct DOM click on the password button/link
      await page
        .evaluate(() => {
          try {
            const elements = Array.from(
              document.querySelectorAll("button, [role='button'], a, span, div, p"),
            );
            for (const el of elements) {
              const txt = ((el as HTMLElement).innerText || "").trim().toLowerCase();
              if (
                /(?:log\s*in\s*with\s*(?:a\s*)?password|fazer\s*login\s*com\s*senha|entrar\s*com\s*(?:uma\s*)?senha|iniciar\s*sesi[oó]n\s*con\s*contrase[nñ]a|密码登录)/i.test(txt) &&
                !txt.includes("esqueci") && !txt.includes("forgot") && !txt.includes("olvid") && !txt.includes("reset")
              ) {
                (el as HTMLElement).click();
                return true;
              }
            }
          } catch {}
          return false;
        })
        .catch(() => false);
      await sleep(500);
    };

    await revealPasswordMode();

    // Fill email
    try {
      await page.fill(emailSelector, email, { timeout: 8_000 });
      await sleep(300);
    } catch {
      if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000))) {
        return { success: true };
      }
      throw new Error(`Campo de e-mail não encontrado na tela de autenticação`);
    }

    // If password field is still not visible after typing email, trigger reveal again
    if (!(await isPasswordInputPresent())) {
      await revealPasswordMode();
    }

    // In Qwen Web, the password field is present on the same form.
    // NEVER press Enter after filling email alone, as Qwen interprets that
    // as a request to sign in via email verification code (passwordless OTP).
    const passwordSelector =
      'input[type="password"], input[name="password"]';
    try {
      await page.waitForSelector(passwordSelector, {
        timeout: 10_000,
      });
    } catch {
      if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000))) {
        return { success: true };
      }
      console.warn(
        `⚠️  [Playwright] Password input not found on ${page.url()}`,
      );
      return {
        success: false,
        reason: "Campo de senha não encontrado na tela de autenticação",
      };
    }

    // Fill password
    try {
      await page.fill(passwordSelector, password, { timeout: 8_000 });
      await sleep(500);
    } catch {
      if (!page.url().includes("/auth") && (await isPageLoggedIn(page, 3000))) {
        return { success: true };
      }
      throw new Error(`Campo de senha não encontrado na tela de autenticação`);
    }

    // Dispatch input/change/blur events so Ant Design / React enables the submit button
    await page
      .evaluate(() => {
        try {
          const emailEl = document.querySelector('input[name="email"], input[type="email"], input[type="text"]') as HTMLInputElement | null;
          const passEl = document.querySelector('input[type="password"], input[name="password"]') as HTMLInputElement | null;
          for (const el of [emailEl, passEl]) {
            if (!el) continue;
            const proto = Object.getPrototypeOf(el);
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) {
              setter.call(el, el.value);
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            el.dispatchEvent(new Event("blur", { bubbles: true }));
          }
        } catch {}
      })
      .catch(() => {});

    await sleep(500);

    // Submit the form: click the submit button if visible; only press Enter as fallback
    // (pressing Enter inside <form> after clicking submit triggers a native HTML form reload on Qwen 0.3.26).
    const submitSelector =
      'button.qwenchat-auth-pc-submit-button, button[type="submit"], button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Fazer login"), button:has-text("Entrar"), button:has-text("Iniciar sesión"), button:has-text("登录")';
    const submitButton = page.locator(submitSelector).first();

    let submitted = false;
    try {
      if (await submitButton.isVisible({ timeout: 2000 }).catch(() => false)) {
        await submitButton.click({ timeout: 2000 }).catch(() => {});
        submitted = true;
      }
    } catch {}

    if (!submitted) {
      await page.evaluate(() => {
        try {
          const btn = document.querySelector(
            'button.qwenchat-auth-pc-submit-button, button[type="submit"]',
          ) as HTMLButtonElement | null;
          if (btn) {
            btn.removeAttribute("disabled");
            btn.classList.remove("ant-btn-disabled");
            btn.click();
          }
        } catch {}
      }).catch(() => {});

      const passInput = page.locator(passwordSelector).first();
      await passInput.press("Enter", { timeout: 2000 }).catch(() => {});
    }
    // Post-submit verification loop: wait up to 15s for captcha, redirect, cookies, or errors
    const postSubmitDeadline = Date.now() + 15_000;
    while (Date.now() < postSubmitDeadline) {
      if (page.isClosed()) break;

      // If a slider/jigsaw challenge appeared after submit, solve it automatically
      if (config.captcha.enabled) {
        await solveVisibleCaptcha(page, {
          waitForMs: 1500,
          maxAttempts: config.captcha.maxAttempts,
          retryDelayMs: config.captcha.retryDelayMs,
          sliderTimeoutMs: config.captcha.sliderTimeoutMs,
        }).catch(() => {});
      }

      // Check for UI error elements in DOM (Ant Design errors, alerts, toasts)
      const errorSelector = [
        ".qwen-chat-v2-toast-text",
        ".qwen-chat-v2-toast-content",
        ".ant-form-item-explain-error",
        ".ant-message-error",
        ".ant-message-notice",
        ".ant-message-custom-content",
        ".ant-notification-notice",
        '[role="alert"]',
        ".qwenchat-auth-error",
        ".auth-error-message",
        ".qwenchat-toast",
      ].join(", ");
      const errorEl = page.locator(errorSelector).first();
      if (await errorEl.isVisible().catch(() => false)) {
        const errorText = (await errorEl.innerText().catch(() => "")).trim();
        if (errorText) {
          const classified = classifyQwenAuthError(undefined, errorText);
          return {
            success: false,
            permanentFailure: classified.isPermanent,
            reason: `Formulário: ${classified.reason}`,
          };
        }
      }

      // Check if an OTP code verification screen appeared (e.g. 2FA / email verification code)
      const codeSelector = [
        'input[placeholder*="code" i]',
        'input[placeholder*="código" i]',
        'input[name*="code" i]',
        ".qwenchat-verification-code-input",
        ".qwenchat-verification-code-input-cell",
        '[aria-label*="Verification code" i]',
        '[aria-label*="código de verificação" i]',
      ].join(", ");
      const codeInput = page.locator(codeSelector).first();
      if (await codeInput.isVisible().catch(() => false)) {
        return {
          success: false,
          reason: "Conta requer código de verificação enviado por e-mail (2FA/OTP)",
        };
      }

      // Check if auth cookie 'token' appeared or localStorage 'token' was populated (Qwen 0.3.26+)
      try {
        const liveCookies = await page.context().cookies();
        const rTokCookie = liveCookies.find((c) => c.name === "refresh_token")?.value;
        const tokCookie = liveCookies.find((c) => c.name === "token")?.value;
        if (tokCookie) {
          return { success: true, token: tokCookie, refreshToken: rTokCookie };
        }
        const currentUrl = page.url();
        if (!currentUrl.includes("/auth") && !currentUrl.includes("/login")) {
          const lsTok = await page
            .evaluate(() => {
              const t = (localStorage.getItem("token") || "").trim();
              if (t) {
                try {
                  document.cookie = `token=${encodeURIComponent(t)}; path=/; domain=.qwen.ai; max-age=31536000`;
                } catch {}
              }
              return t;
            })
            .catch(() => "");
          if (lsTok) {
            await page
              .context()
              .addCookies([
                {
                  name: "token",
                  value: lsTok,
                  domain: ".qwen.ai",
                  path: "/",
                  expires: Math.floor(Date.now() / 1000) + 31536000,
                  httpOnly: false,
                  secure: true,
                  sameSite: "Lax",
                },
              ])
              .catch(() => {});
            return { success: true, token: lsTok, refreshToken: rTokCookie };
          }
          if (await isPageLoggedIn(page, 3000)) {
            return { success: true, refreshToken: rTokCookie };
          }
        }
      } catch {}

      await sleep(1000);
    }

    // Final check
    if (await isPageLoggedIn(page, 3000)) {
      return { success: true };
    }

    return {
      success: false,
      reason: "A página permaneceu na tela de autenticação após envio do formulário",
    };
  } catch (err: any) {
    console.warn(`⚠️  [Playwright] UI login error: ${err?.message || err}`);
    return { success: false, reason: err?.message || String(err) };
  }
}

const REFRESH_BACKOFF_BASE_MS = 2_000;
const REFRESH_BACKOFF_MAX_MS = 60_000;
const refreshTokenFailureBackoff = new Map<
  string,
  { failures: number; nextAttemptAt: number }
>();

function recordRefreshTokenFailure(accountId: string): void {
  const prev = refreshTokenFailureBackoff.get(accountId);
  const failures = (prev?.failures ?? 0) + 1;
  const backoffMs = Math.min(
    REFRESH_BACKOFF_MAX_MS,
    REFRESH_BACKOFF_BASE_MS * Math.pow(2, Math.min(failures - 1, 5)),
  );
  refreshTokenFailureBackoff.set(accountId, {
    failures,
    nextAttemptAt: Date.now() + backoffMs,
  });
}

export function resetRefreshTokenBackoffForTests(): void {
  refreshTokenFailureBackoff.clear();
}

/**
 * Silently refresh the short-lived access token (15m) using the 30-day refresh_token.
 * Uses official in-page fetch matching Qwen Web /api/v2/auths/refresh verified in HAR.
 */
export async function refreshAccountToken(
  accountId: string,
  options: { bypassBackoff?: boolean } = {},
): Promise<{ success: boolean; token?: string; error?: string }> {
  const page = accountPages.get(accountId);
  if (!page || page.isClosed()) {
    return { success: false, error: "Account page not active" };
  }

  if (!options.bypassBackoff) {
    const backoffState = refreshTokenFailureBackoff.get(accountId);
    if (backoffState && Date.now() < backoffState.nextAttemptAt) {
      return {
        success: false,
        error: `Token refresh in backoff (${Math.ceil((backoffState.nextAttemptAt - Date.now()) / 1000)}s left)`,
      };
    }
  }

  // 1. Get refresh token from SQLite session, localStorage, or browser cookies (Qwen 0.3.26+)
  const { getStoredAuthSession, saveAuthSession } = await import("../core/database.ts");
  const session = getStoredAuthSession(accountId);
  let refreshToken = session?.refreshToken;

  if (!refreshToken) {
    try {
      refreshToken =
        (await page.evaluate(() => localStorage.getItem("refresh_token") || "")) ||
        undefined;
    } catch {}
  }

  if (!refreshToken) {
    try {
      const liveCookies = await page.context().cookies();
      refreshToken = liveCookies.find((c) => c.name === "refresh_token")?.value;
    } catch {}
  }

  // 2. If we have a refresh token, invoke the working refresh endpoint in-page
  if (refreshToken) {
    try {
      const webVersion = getQwenWebVersion();
      const refreshResult = await withTimeout(
        page.evaluate(
          async ({ rTok, tz, version }) => {
            try {
              const response = await fetch("https://auth.qwen.ai/api/v2/auths/refresh", {
                method: "GET",
                credentials: "include",
                signal: AbortSignal.timeout(10_000),
                headers: {
                  accept: "application/json, text/plain, */*",
                  source: "web",
                  version,
                  "x-request-origin": "https://chat.qwen.ai",
                  timezone: tz,
                  authorization: `Bearer ${rTok}`,
                },
              });
              const json = await response.json().catch(() => null);
              return { ok: response.ok, status: response.status, data: json };
            } catch (e: any) {
              return { ok: false, error: e.message };
            }
          },
          { rTok: refreshToken, tz: formatAsciiTimezone(), version: webVersion },
        ),
        15_000,
        `Token refresh page.evaluate timed out for ${accountId}`,
      ).catch((err: any) => ({ ok: false, error: err?.message || String(err), data: null }));

      const json = refreshResult?.data;
      if (json && json.success === true && json.data) {
        const newAccessToken = json.data.access_token || json.data.token;
        const newRefreshToken = json.data.refresh_token || refreshToken;

        if (newAccessToken) {
          // Update browser cookie and localStorage
          await page.context().addCookies([
            {
              name: "token",
              value: newAccessToken,
              domain: ".qwen.ai",
              path: "/",
              expires: Math.floor(Date.now() / 1000) + 31536000,
              httpOnly: false,
              secure: true,
              sameSite: "Lax",
            },
          ]);

          await page
            .evaluate(
              ({ tok, rTok }) => {
                try {
                  localStorage.removeItem("qwen_token_logged_out_marker");
                  localStorage.setItem("token", tok);
                  localStorage.setItem("access_token", tok);
                  if (rTok) localStorage.setItem("refresh_token", rTok);
                  document.cookie = `token=${encodeURIComponent(tok)}; path=/; domain=.qwen.ai; max-age=31536000`;
                } catch {}
              },
              { tok: newAccessToken, rTok: newRefreshToken },
            )
            .catch(() => {});

          // Update memory cache
          const liveCookies = await page.context().cookies();
          const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
          const cache = getHeaderCache(accountId);
          cache.headers.cookie = cookieStr;
          cache.lastRefresh = Date.now();
          cookieCaches.set(accountId, { cookie: cookieStr, timestamp: Date.now() });
          if (hasRequiredQwenHeaders(cache.headers)) {
            markAccountHeadersReady(accountId);
          }

          // Update SQLite session with new tokens
          saveAuthSession(accountId, {
            cookie: cookieStr,
            userAgent: cache.headers["user-agent"] || session?.userAgent || "",
            bxV: cache.headers["bx-v"] || session?.bxV || getQwenBxVersion(),
            bxUa: cache.headers["bx-ua"] || session?.bxUa || "",
            bxUmidtoken: cache.headers["bx-umidtoken"] || session?.bxUmidtoken || "",
            secChUa: cache.headers["sec-ch-ua"] || session?.secChUa,
            secChUaMobile: cache.headers["sec-ch-ua-mobile"] || session?.secChUaMobile,
            secChUaPlatform: cache.headers["sec-ch-ua-platform"] || session?.secChUaPlatform,
            version: cache.headers["version"] || session?.version,
            userId: session?.userId,
            tokenExpiresAt: parseJwtExpiry(newAccessToken) || undefined,
            refreshToken: newRefreshToken,
            capturedAt: Date.now(),
          });

          refreshTokenFailureBackoff.delete(accountId);
          return { success: true, token: newAccessToken };
        }
      }
    } catch {}
  }

  // 3. Fallback: if refresh_token was invalid/absent or refresh failed, do clean API login
  const { getAccountCredentials } = await import("../core/accounts.ts");
  const creds = getAccountCredentials(accountId);
  if (creds && creds.email && creds.password) {
    const apiResult = await loginViaApi(page, creds.email, creds.password, accountId);
    if (apiResult.success) {
      const liveCookies = await page.context().cookies();
      const tokenCookie = liveCookies.find((c) => c.name === "token");
      if (tokenCookie) {
        const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const cache = getHeaderCache(accountId);
        cache.headers.cookie = cookieStr;
        cache.lastRefresh = Date.now();
        cookieCaches.set(accountId, { cookie: cookieStr, timestamp: Date.now() });
        if (hasRequiredQwenHeaders(cache.headers)) {
          markAccountHeadersReady(accountId);
        }
        saveAuthSession(accountId, {
          cookie: cookieStr,
          userAgent: cache.headers["user-agent"] || session?.userAgent || "",
          bxV: cache.headers["bx-v"] || session?.bxV || getQwenBxVersion(),
          bxUa: cache.headers["bx-ua"] || session?.bxUa || "",
          bxUmidtoken: cache.headers["bx-umidtoken"] || session?.bxUmidtoken || "",
          secChUa: cache.headers["sec-ch-ua"] || session?.secChUa,
          secChUaMobile: cache.headers["sec-ch-ua-mobile"] || session?.secChUaMobile,
          secChUaPlatform: cache.headers["sec-ch-ua-platform"] || session?.secChUaPlatform,
          version: cache.headers["version"] || session?.version,
          userId: session?.userId,
          tokenExpiresAt: parseJwtExpiry(tokenCookie.value) || undefined,
          refreshToken: apiResult.refreshToken,
          capturedAt: Date.now(),
        });
        refreshTokenFailureBackoff.delete(accountId);
        return { success: true, token: tokenCookie.value };
      }
    }
  }

  recordRefreshTokenFailure(accountId);
  return { success: false, error: "Could not refresh or re-authenticate token" };
}

// ─── Header Capture ───────────────────────────────────────────────────────────

/**
 * Capture a complete anti-fraud header set from a browser completion request.
 * The optional page and timeout make the capture path independently testable
 * without starting a real browser.
 */
/**
 * One-shot guest recovery for header capture: silent token refresh first,
 * then a real re-login when credentials exist. Returns a named reason on
 * failure so the settle error tells the operator exactly which step died
 * (externally-added accounts often have no stored credentials — the remedy
 * is `qpx login`, not more reloads).
 */
export async function recoverGuestSessionForCapture(
  page: Page,
  accountId: string,
): Promise<{ ok: boolean; reason: string }> {
  const silent = await refreshAccountToken(accountId).catch(() => ({ success: false }));
  if (silent.success) {
    await page
      .goto(qwenUrl("/"), {
        waitUntil: "domcontentloaded",
        timeout: Math.min(config.timeouts.navigation, 60_000),
      })
      .catch(() => {});
    await sleep(1500);
    if (await isPageLoggedIn(page, 6000).catch(() => false)) {
      console.log(
        `⚡ [Playwright] Guest session recovered via silent refresh for ${accountId}`,
      );
      return { ok: true, reason: "silent-refresh" };
    }
  }

  const { getAccountCredentials } = await import("../core/accounts.ts");
  const creds = getAccountCredentials(accountId);
  if (!creds?.email || !creds?.password) {
    return {
      ok: false,
      reason: "no stored credentials for re-login (run 'qpx login' for this account)",
    };
  }
  const okLogin = await loginToQwen(accountId, creds.email, creds.password).catch(
    () => false,
  );
  if (!okLogin) return { ok: false, reason: "re-login failed" };
  await page
    .goto(qwenUrl("/"), {
      waitUntil: "domcontentloaded",
      timeout: Math.min(config.timeouts.navigation, 60_000),
    })
    .catch(() => {});
  await sleep(2000);
  if (await isPageLoggedIn(page, 6000).catch(() => false)) {
    console.log(
      `⚡ [Playwright] Guest session recovered via re-login for ${accountId}`,
    );
    return { ok: true, reason: "re-login" };
  }
  return { ok: false, reason: "still not logged in after re-login" };
}

export async function captureQwenHeaders(
  accountId: string,
  pageOverride?: Page,
  timeoutMs = config.timeouts.headers,
  triggerGraceMs = HEADER_CAPTURE_TRIGGER_GRACE_MS,
): Promise<void> {
  const page = pageOverride ?? accountPages.get(accountId);
  if (!page || page.isClosed()) {
    throw new Error(`Playwright page unavailable for header capture: ${accountId}`);
  }

  touchAccountActivity(accountId);
  const cache = getHeaderCache(accountId);

  // Negative cache: a capture that just failed on this page would fail again
  // the same way for ~70s. Fail fast instead so callers rotate/fall back to a
  // stale-but-usable cache rather than stacking identical captures (mutex
  // timeouts cascaded in production logs on stuck accounts).
  const lastFailureAt = lastHeaderCaptureFailureAt.get(accountId) ?? 0;
  if (
    lastFailureAt > 0 &&
    Date.now() - lastFailureAt < HEADER_CAPTURE_FAILURE_BACKOFF_MS &&
    !hasRequiredQwenHeaders(cache.headers)
  ) {
    throw new Error(
      `Header capture for ${accountId} failed ${Math.round((Date.now() - lastFailureAt) / 1000)}s ago; backing off instead of re-entering a stuck capture`,
    );
  }

  let cleanupRoute = async () => {};
  try {
    return await new Promise<void>((resolve, reject) => {
      let settled = false;
      let routeRegistered = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let routeHandler: (route: any, request: any) => Promise<void>;
      let sawIncompleteHeaders = false;
      let headersCaptured = false;
      let retriggerRequested = false;
      let lastAttemptGraceTimedOut = false;
      let lastAttemptInputMissing = false;
      let graceTimeoutCount = 0;
      let wakeTriggerLoop: (() => void) | undefined;
      let guestRecoveryAttempted = false;
      let deadline = Date.now() + timeoutMs;
      const remainingBudgetMs = () => deadline - Date.now();
      // Grace-window challenge watcher + /api/v2/chats/new diagnosis (see the
      // handlers below). The send click only fires a completion after the SPA
      // creates the chat; a failed/punished chats/new or a post-click modal
      // leaves the grace window silent, which used to be indistinguishable
      // from a dead page.
      let graceWatcher: ReturnType<typeof setInterval> | undefined;
      let graceWatcherBusy = false;
      let chatsNewDiagnosis = "";
      let chatsNewObserverRegistered = false;
      // Per-attempt failure classification for the final capture error: the
      // bare grace-timeout message used to leave every blind spot (dead
      // session, inert send button, unresolved challenge, unhydrated SPA)
      // indistinguishable in remote logs.
      let chatsNewSeenThisAttempt = false;
      let challengeSeenDuringGrace = false;
      let lastFailureHint = "";

      cleanupRoute = async () => {
        if (chatsNewObserverRegistered) {
          chatsNewObserverRegistered = false;
          try {
            const off = (page as any).off ?? (page as any).removeListener;
            if (typeof off === "function") {
              off.call(page, "response", onChatsNewResponse);
            }
          } catch {}
        }
        if (!routeRegistered) return;
        routeRegistered = false;
        if (!page.isClosed()) {
          try {
            await page.unroute("**/api/v2/chat/completions*", routeHandler);
          } catch {}
        }
      };

      const wakeTrigger = () => {
        const wake = wakeTriggerLoop;
        wakeTriggerLoop = undefined;
        wake?.();
      };

      // The SPA calls POST /api/v2/chats/new before every completion. Watching
      // that response turns a blind grace timeout into an actionable reason
      // (auth wall, WAF punish HTML, rate limit) and re-triggers immediately
      // on hard failures instead of waiting out the grace window.
      const onChatsNewResponse = (response: any) => {
        try {
          const url =
            typeof response?.url === "function"
              ? response.url()
              : String(response?.url ?? "");
          if (!url.includes("/api/v2/chats/new")) return;
          chatsNewSeenThisAttempt = true;
          const status = typeof response?.status === "function" ? response.status() : 0;
          let contentType = "";
          try {
            contentType = response.headers?.()["content-type"] ?? "";
          } catch {}
          const isHtml = contentType.includes("text/html");
          if (status < 400 && !isHtml) return;
          const diagnosis = `POST /api/v2/chats/new -> ${status}${isHtml ? " (html/punish)" : ""}`;
          if (diagnosis !== chatsNewDiagnosis) {
            chatsNewDiagnosis = diagnosis;
            console.warn(
              `⚠️  [Playwright] Header capture send blocked for ${accountId}: ${diagnosis}`,
            );
          }
          if (status === 401 || status === 403 || isHtml) {
            retriggerRequested = true;
            wakeTrigger();
          }
        } catch {}
      };

      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (graceWatcher) {
          clearInterval(graceWatcher);
          graceWatcher = undefined;
        }
        void cleanupRoute();
        // A trigger loop parked between attempts has to be released, otherwise it
        // stays pending forever behind an already-settled capture.
        wakeTrigger();
        // When a trigger grace period expired (page fired no completion request),
        // log the OUTCOME so the operator can see whether the retry loop
        // recovered or the account is being rotated into cooldown — the bare
        // per-attempt warning leaves that dangling.
        if (graceTimeoutCount > 0) {
          if (headersCaptured) {
            console.log(
              `✅ [Playwright] Header capture recovered for ${accountId} after ${graceTimeoutCount} silent send(s)`,
            );
          } else {
            console.warn(
              `❌ [Playwright] Header capture failed for ${accountId} after ${graceTimeoutCount} silent send(s): ${error?.message ?? "no completion request"}`,
            );
          }
        }
        if (!headersCaptured) {
          unmarkAccountHeadersReady(accountId);
          if (error) {
            lastHeaderCaptureFailureAt.set(accountId, Date.now());
          }
        } else {
          lastHeaderCaptureFailureAt.delete(accountId);
        }
        if (error) reject(error);
        else resolve();
      };

    const incompleteHeadersError = () =>
      new Error(
        `Header capture returned incomplete anti-fraud headers for ${accountId}`,
      );

    /**
     * Once a request has been intercepted without bx headers, that is the
     * diagnosis worth reporting: whatever ran out afterwards (budget, a failed
     * re-trigger) is only how the capture ran out of road. The wording is also
     * what the retry policy maps to an account-init cooldown.
     */
    const captureFailure = (fallback: Error) => {
      const base = sawIncompleteHeaders ? incompleteHeadersError() : fallback;
      if (chatsNewDiagnosis) {
        return new Error(`${base.message} (${chatsNewDiagnosis} blocked the send)`);
      }
      return lastFailureHint ? new Error(`${base.message} (${lastFailureHint})`) : base;
    };

    const armOverallDeadline = () => {
      if (settled) return;
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(
        () => {
          console.warn(`⏱️  [Playwright] Header capture timeout for ${accountId}`);
          settle(
            captureFailure(new Error(`Header capture timed out for ${accountId}`)),
          );
        },
        Math.max(1, remainingBudgetMs()),
      );
    };

    // The send either produces the completion request within a second or two,
    // or the UI is blocked and never will. Waiting out the whole header budget
    // past this point only stalls the caller and, during account init, buys a
    // five-minute cooldown for nothing.
    // A challenge/modal that appears AFTER the click (during the grace wait)
    // leaves the send inert: the completion never fires and the grace expiry
    // alone cannot tell a punish from a dead page. Poll cheaply, clear when
    // present (extending the deadline like triggerSend does), then re-trigger
    // the send against the cleared page.
    const watchForChallengeDuringGrace = async () => {
      if (settled || headersCaptured || graceWatcherBusy) return;
      graceWatcherBusy = true;
      try {
        if (!(await hasVisibleChallengeMarkers(page))) return;
        challengeSeenDuringGrace = true;
        const startedAt = Date.now();
        await clearVisibleChallenge(page);
        if (settled || headersCaptured) return;
        deadline += Math.max(0, Date.now() - startedAt);
        retriggerRequested = true;
        wakeTrigger();
      } catch {
        // The grace timeout remains the backstop.
      } finally {
        graceWatcherBusy = false;
      }
    };

    const armTriggerGrace = (attempt: number) => {
      // A capture that already landed is only waiting out its settle delay, so
      // the send that produced it must not arm a deadline against it.
      if (settled || headersCaptured) return;
      if (timeout) clearTimeout(timeout);
      if (graceWatcher) {
        clearInterval(graceWatcher);
        graceWatcher = undefined;
      }
      // The FIRST send types into a page whose bx SDK may not have computed its
      // tokens yet — a cold page almost never produces a request from the first
      // send, so waiting out the full 15s grace is pure stall. Fail it fast and
      // let the retry loop reload + re-send (warm SDK) instead. Never exceed the
      // caller-provided grace (tests inject tiny windows and expect them held).
      const firstSendGraceMs = Math.min(FIRST_TRIGGER_GRACE_MS, triggerGraceMs);
      timeout = setTimeout(
        () => {
          if (graceWatcher) {
            clearInterval(graceWatcher);
            graceWatcher = undefined;
          }
          graceTimeoutCount++;
          if (challengeSeenDuringGrace && !chatsNewSeenThisAttempt) {
            lastFailureHint =
              "challenge visible during grace window and no chats/new followed";
          } else if (!chatsNewSeenThisAttempt) {
            lastFailureHint =
              "send produced no chats/new request (click not registered or page not hydrated)";
            // No network trace of the send at all: the page state is stuck,
            // so reload on the NEXT attempt instead of preserving a warm SDK
            // that never fired (the attempt>=3 reload rule was too slow).
            lastAttemptInputMissing = true;
          } else {
            lastFailureHint =
              "chats/new fired but no completion request followed";
          }
          console.warn(
            `⏱️  [Playwright] Header capture produced no completion request for ${accountId} (attempt ${graceTimeoutCount}): ${lastFailureHint}`,
          );
          // The page is likely blocked by WAF/captcha or in a broken state.
          // Instead of settling immediately, trigger a retry with a page
          // reload so the next attempt starts from a fresh state.
          lastAttemptGraceTimedOut = true;
          retriggerRequested = true;
          wakeTrigger();
        },
        Math.max(
          1,
          Math.min(
            remainingBudgetMs(),
            attempt === 1 ? firstSendGraceMs : triggerGraceMs,
          ),
        ),
      );
      graceWatcher = setInterval(() => {
        void watchForChallengeDuringGrace();
      }, HEADER_CAPTURE_CHALLENGE_WATCH_MS);
      graceWatcher.unref?.();
    };

    routeHandler = async (route: any, request: any) => {
      if (settled) {
        // A route installed immediately before timeout must not poison future
        // browser traffic after the capture operation has completed.
        await route.continue().catch(() => {});
        return;
      }

      const reqHeaders = request.headers();
      // Capture the REAL browser request headers — including version and the
      // client-hint fingerprint — so the Node paths reuse exactly what the live
      // browser sends (anti-hardcoded: no stale Chrome/version literals).
      const capturedHeaders: Record<string, string> = {
        cookie: reqHeaders["cookie"] || "",
        "bx-ua": reqHeaders["bx-ua"] || "",
        "bx-umidtoken": reqHeaders["bx-umidtoken"] || "",
        "bx-v": reqHeaders["bx-v"] || getQwenBxVersion(),
        "user-agent": reqHeaders["user-agent"] || "",
        "x-request-id": reqHeaders["x-request-id"] || "",
        "version": reqHeaders["version"] || "",
        "sec-ch-ua": reqHeaders["sec-ch-ua"] || "",
        "sec-ch-ua-mobile": reqHeaders["sec-ch-ua-mobile"] || "?0",
        "sec-ch-ua-platform": reqHeaders["sec-ch-ua-platform"] || "",
      };

      // Extract chat_id and parent_id from POST body for session coherence
      try {
        const postData = typeof request.postData === "function" ? request.postData() : null;
        if (postData) {
          const payload = JSON.parse(postData);
          if (payload.chat_id) capturedHeaders["x-chat-id"] = payload.chat_id;
          if (payload.parent_id !== undefined)
            capturedHeaders["x-parent-id"] = payload.parent_id || "";
        }
      } catch {
        // Ignore parse errors or missing postData
      }

      if (
        !hasRequiredQwenHeaders(capturedHeaders) ||
        !hasValidAuthToken(capturedHeaders.cookie)
      ) {
        // Not evidence the page is broken: the SDK also fires completions
        // before it has computed its token. The request still must never reach
        // Qwen, but the capture keeps its route and spends another send —
        // failing here would throw away a budget that is still nearly full.
        sawIncompleteHeaders = true;
        await route.abort("aborted").catch(() => {});
        // Aborting kills the UI's send, so nothing will re-fire on its own.
        retriggerRequested = true;
        wakeTrigger();
        return;
      }

      const reqAuthHeader = reqHeaders["authorization"] || reqHeaders["Authorization"];
      if (typeof reqAuthHeader === "string" && reqAuthHeader.startsWith("Bearer ")) {
        const bearerJwt = reqAuthHeader.slice(7).trim();
        const bearerExp = parseJwtExpiry(bearerJwt);
        const cookieExp = parseJwtExpiry(capturedHeaders.cookie);
        if (bearerJwt && (!cookieExp || (bearerExp && bearerExp > cookieExp))) {
          if (/(?:^|;\s*)token=/.test(capturedHeaders.cookie)) {
            capturedHeaders.cookie = capturedHeaders.cookie.replace(
              /(^|;\s*)token=[^;]*/,
              `$1token=${bearerJwt}`,
            );
          } else {
            capturedHeaders.cookie = capturedHeaders.cookie
              ? `${capturedHeaders.cookie}; token=${bearerJwt}`
              : `token=${bearerJwt}`;
          }
        }
      }

      headersCaptured = true;
      if (timeout) clearTimeout(timeout);
      cache.headers = capturedHeaders;
      if (capturedHeaders["version"]) {
        updateQwenWebVersion(capturedHeaders["version"]);
      }
      if (capturedHeaders["bx-v"]) {
        updateQwenBxVersion(capturedHeaders["bx-v"]);
      }
      markAccountHeadersReady(accountId);
      cache.lastRefresh = Date.now();
      // Header interception can set challenge/session cookies, so do not reuse
      // a cookie snapshot taken before this browser request.
      cookieCaches.delete(accountId);
      touchAccountActivity(accountId);

      // Persist captured anti-bot headers to SQLite for instant boot
      try {
        const { saveAuthSession } = await import("../core/database.ts");
        const { parseJwtExpiry } = await import("../utils/jwt.ts");
        const tokenExpiry = parseJwtExpiry(capturedHeaders.cookie);
        let rTok: string | undefined;
        try {
          rTok =
            (await page.evaluate(() => localStorage.getItem("refresh_token") || "")).trim() ||
            undefined;
        } catch {}
        saveAuthSession(accountId, {
          cookie: capturedHeaders.cookie,
          userAgent: capturedHeaders["user-agent"],
          bxV: capturedHeaders["bx-v"],
          bxUa: capturedHeaders["bx-ua"],
          bxUmidtoken: capturedHeaders["bx-umidtoken"],
          secChUa: capturedHeaders["sec-ch-ua"],
          secChUaMobile: capturedHeaders["sec-ch-ua-mobile"],
          secChUaPlatform: capturedHeaders["sec-ch-ua-platform"],
          version: capturedHeaders["version"],
          tokenExpiresAt: tokenExpiry || undefined,
          refreshToken: rTok,
          capturedAt: Date.now(),
        });
      } catch {}

      await route.abort("aborted").catch(() => {});
      await sleep(HEADER_CAPTURE_SETTLE_MS);
      settle();
    };

    // Navigate to the stable chat page. Only the first attempt pays for this:
    // a re-trigger types into the page that is already loaded, and reloading
    // would throw away the bx SDK state that just finished warming up.
    const openChatPage = async (forceReload = false) => {
      if (settled || page.isClosed()) return;
      if (!forceReload && (page as any).__qwenChatHomeLoaded) {
        delete (page as any).__qwenChatHomeLoaded;
        await sleep(500);
        return;
      }
      await page.goto(qwenUrl("/"), {
        waitUntil: "domcontentloaded",
        timeout: Math.min(config.timeouts.navigation, timeoutMs),
      });
      if (settled || page.isClosed()) return;
      await sleep(2000);
    };

    /** Type the probe message and send it, then wait out the grace window. */
    const triggerSend = async (attempt: number) => {
      if (settled || page.isClosed()) return;
      chatsNewSeenThisAttempt = false;
      challengeSeenDuringGrace = false;
      // Pause the header-capture timeout while actively clearing a visible captcha
      // so the overall timer does not close/reset the page mid-drag.
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      if (graceWatcher) {
        clearInterval(graceWatcher);
        graceWatcher = undefined;
      }
      const challengeStartedAt = Date.now();
      await clearVisibleChallenge(page);
      if (settled || page.isClosed()) return;
      deadline += Math.max(0, Date.now() - challengeStartedAt);
      armOverallDeadline();

      if (attempt === 1 && typeof page.context === "function") {
        try {
          const liveCookies = await page.context().cookies();
          const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
          if (hasValidAuthToken(cookieStr) && isTokenExpiringSoon(cookieStr, 2)) {
            const preRefresh = await refreshAccountToken(accountId, { bypassBackoff: true }).catch(
              () => ({ success: false }),
            );
            if (preRefresh?.success && !page.isClosed()) {
              await page.goto(qwenUrl("/"), {
                waitUntil: "domcontentloaded",
                timeout: Math.min(config.timeouts.navigation, timeoutMs),
              }).catch(() => {});
              await sleep(Math.min(1500, Math.max(50, Math.floor(timeoutMs / 6))));
            }
          }
        } catch {}
      }

      // Session-expiry check: if the page redirected to /auth or /login,
      // re-login immediately.
      // On attempt 1, skip probe because the session was just verified during init.
      // On attempt 2+, probe isPageLoggedIn to catch revoked sessions or guest state
      // immediately without waiting for repeated silent timeouts.
      const currentUrl = typeof page.url === "function" ? page.url() : "";
      const isAuthUrl = currentUrl.includes("/auth") || currentUrl.includes("/login");
      const isSuspectedGuest = isAuthUrl || (attempt >= 2 && !(await isPageLoggedIn(page, 5000)));
      if (isSuspectedGuest) {
        // Try fast silent token refresh first using the 30-day refresh_token in-page (~200ms)
        const silentRefresh = await refreshAccountToken(accountId);
        let refreshedLoggedIn = false;
        if (silentRefresh.success) {
          console.log(
            `⚡ [Playwright] Token refreshed silently during header capture for ${accountId}`,
          );
          await page.goto(qwenUrl("/"), {
            waitUntil: "domcontentloaded",
            timeout: Math.min(config.timeouts.navigation, timeoutMs),
          }).catch(() => {});
          await sleep(Math.min(1500, Math.max(50, Math.floor(timeoutMs / 6))));
          refreshedLoggedIn = await isPageLoggedIn(page, 6000);
          if (refreshedLoggedIn) {
            armOverallDeadline();
          }
        }

        const { getAccountCredentials } = await import("../core/accounts.ts");
        const creds = getAccountCredentials(accountId);
        const hasCreds = Boolean(creds && creds.email && creds.password);
        const stillSuspected =
          !silentRefresh.success ||
          (!refreshedLoggedIn && (isAuthUrl || hasCreds));
        if (stillSuspected) {
          if (hasCreds && creds) {
            console.warn(
              `⚠️  [Playwright] Session expired or guest state detected during header capture for ${accountId}; re-authenticating...`,
            );
            armOverallDeadline();
            const ok = await loginToQwen(accountId, creds.email, creds.password);
            if (ok) {
              // Re-login navigated; load the chat page and wait for hydration so
              // the check below probes a live authenticated chat page.
              await page.goto(qwenUrl("/"), {
                waitUntil: "domcontentloaded",
                timeout: Math.min(config.timeouts.navigation, timeoutMs),
              });
              await sleep(2000);
            }
            if (!ok || !(await isPageLoggedIn(page, 6000))) {
              settle(
                new Error(
                  `Header capture failed for ${accountId}: re-login after session expiry did not succeed`,
                ),
              );
              return;
            }
            armOverallDeadline();
            if (settled || page.isClosed()) return;
          } else {
            settle(
              new Error(
                `Header capture failed for ${accountId}: session expired and no credentials available for re-login (run 'qpx login')`,
              ),
            );
            return;
          }
        }
      }

      if (settled || page.isClosed()) return;

      // Prefer the Qwen-specific input selector first (stable against the DOM
      // picking a sibling textarea/contenteditable), then fall back to generic.
      // Mirrors upstream 5b3fd3e (robust account header capture).
      const inputSelector =
        "textarea.message-input-textarea, textarea[placeholder*='Ask' i], textarea[placeholder*='Pergunte' i], textarea";
      // Bound the appearance wait: a page that never renders the chat input is
      // blocked (WAF interstitial, punish document, or failed SPA hydration).
      // Unbounded, page.focus would burn its 60s default timeout on every
      // attempt, freezing the whole capture and cooling a healthy account with
      // AuthInitFailed. A miss marks the attempt for a reload instead.
      const inputLocator = page.locator(inputSelector).first();
      try {
        await inputLocator.waitFor({
          state: "visible",
          timeout: Math.max(
            1,
            Math.min(CHAT_INPUT_APPEAR_TIMEOUT_MS, remainingBudgetMs()),
          ),
        });
      } catch {
        if (settled || page.isClosed()) return;
        // A missing chat input on a fresh (virgin-profile) sign-in is the
        // guest/onboarding signature: the SPA rendered the landing page
        // without an authenticated composer. Reloading re-renders the same
        // guest page forever (observed loop through 3 attempts + outer
        // retries: "Aquecendo..." with an authenticated device that never
        // gets a session). Probe login state once per capture here: guest
        // -> one silent-refresh/re-login recovery mid-capture; still no
        // input after recovery -> settle with the named hint so the caller
        // backs off instead of looping.
        const loggedIn = await isPageLoggedIn(page, 5000).catch(() => false);
        if (!loggedIn) {
          if (guestRecoveryAttempted) {
            settle(
              captureFailure(
                new Error(
                  `Header capture failed for ${accountId}: chat input never appeared and page is not logged in (guest session)`,
                ),
              ),
            );
            return;
          }
          guestRecoveryAttempted = true;
          console.warn(
            `⚠️  [Playwright] Chat input missing and page not logged in for ${accountId} (attempt ${attempt}); attempting one silent-refresh/re-login recovery instead of reloading blindly`,
          );
          const recovered = await recoverGuestSessionForCapture(page, accountId);
          if (!recovered.ok) {
            settle(
              captureFailure(
                new Error(
                  `Header capture failed for ${accountId}: chat input never appeared and guest recovery failed (${recovered.reason})`,
                ),
              ),
            );
            return;
          }
          await sleep(Math.min(1500, Math.max(50, Math.floor(timeoutMs / 6))));
          retriggerRequested = true;
          wakeTrigger();
          return;
        }
        console.warn(
          `⏱️  [Playwright] Chat input never appeared for ${accountId} (attempt ${attempt}); reloading`,
        );
        lastFailureHint = "chat input never appeared";
        lastAttemptInputMissing = true;
        retriggerRequested = true;
        wakeTrigger();
        return;
      }
      if (settled || page.isClosed()) return;
      const inputActionTimeoutMs = Math.max(
        1,
        Math.min(CHAT_INPUT_ACTION_TIMEOUT_MS, remainingBudgetMs()),
      );
      let interactionSucceeded = false;
      for (let interactionTry = 1; interactionTry <= 2; interactionTry++) {
        if (settled || page.isClosed()) return;
        try {
          if (typeof (inputLocator as any).focus === "function") {
            await (inputLocator as any).focus({ timeout: inputActionTimeoutMs }).catch(() => {});
          } else {
            await page.focus(inputSelector, { timeout: inputActionTimeoutMs }).catch(() => {});
          }
          if (settled || page.isClosed()) return;
          if (typeof (inputLocator as any).fill === "function") {
            await (inputLocator as any).fill("a", { timeout: inputActionTimeoutMs }).catch(() => {});
          } else {
            await page.fill(inputSelector, "a", { timeout: inputActionTimeoutMs }).catch(() => {});
          }

          if (typeof page.evaluate === "function") {
            await page.evaluate((sel) => {
              const el = document.querySelector(sel) as HTMLTextAreaElement | null;
              if (el) {
                el.focus();
                const nativeSetter = Object.getOwnPropertyDescriptor(
                  window.HTMLTextAreaElement.prototype,
                  "value",
                )?.set;
                if (nativeSetter) {
                  nativeSetter.call(el, "a");
                } else {
                  el.value = "a";
                }
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
              }
            }, inputSelector).catch(() => {});
          }
          interactionSucceeded = true;
          break;
        } catch {
          if (settled || page.isClosed()) return;
          if (interactionTry === 1) {
            await sleep(300);
          }
        }
      }
      if (!interactionSucceeded) {
        // The input detached mid-interaction (challenge overlay, SPA
        // re-render): only a fresh load recovers it.
        if (settled || page.isClosed()) return;
        console.warn(
          `⏱️  [Playwright] Chat input interaction failed for ${accountId} (attempt ${attempt}); reloading`,
        );
        lastFailureHint = "chat input interaction failed (detached mid-typing)";
        lastAttemptInputMissing = true;
        retriggerRequested = true;
        wakeTrigger();
        return;
      }
      if (settled || page.isClosed()) return;

      // Wait up to 3s for React to enable the send button after typing.
      // Only a genuine wait timeout counts as "never enabled" — a missing
      // waitForFunction (thin page doubles) keeps the legacy Enter fallback.
      let sendButtonEnabled = true;
      if (typeof page.waitForFunction === "function") {
        try {
          await page.waitForFunction(() => {
            const btn = document.querySelector(
              ".message-input-right-button-send .send-button, .message-input-right-button-send button, .chat-prompt-send-button, button.send-button, button[aria-label*='Send' i], button[aria-label*='Enviar' i], .send-button-container button"
            ) as HTMLButtonElement | null;
            return btn && !btn.disabled && !btn.classList.contains("disabled") && btn.getAttribute("aria-disabled") !== "true";
          }, { timeout: 3000 });
        } catch (error) {
          sendButtonEnabled = !String(
            error instanceof Error ? error.message : error ?? "",
          ).includes("Timeout");
          await sleep(500);
        }
      }
      if (settled || page.isClosed()) return;

      const sendSelectors = [
        ".message-input-right-button-send .send-button",
        ".message-input-right-button-send button",
        ".chat-prompt-send-button",
        "button.send-button",
        "button[aria-label*='Send' i]",
        "button[aria-label*='Enviar' i]",
        ".send-button-container button",
      ];

      let clicked = false;
      for (const selector of sendSelectors) {
        if (settled || page.isClosed()) return;
        try {
          const btn = await page.$(selector);
          if (btn && (await btn.isVisible())) {
            const isDisabled = await page.evaluate((el) => {
              const b = el as HTMLButtonElement;
              return (
                b.disabled ||
                b.classList.contains("disabled") ||
                b.getAttribute("aria-disabled") === "true"
              );
            }, btn);
            if (!isDisabled) {
              try {
                await btn.click({ delay: 50, timeout: inputActionTimeoutMs });
                clicked = true;
                break;
              } catch {
                // Click intercepted/detached: try the next selector, then the
                // Enter fallback below. Never mark clicked on failure — the
                // old .catch(()=>{}) did, silently skipping the fallback and
                // leaving the grace window to expire with nothing sent.
              }
            }
          }
        } catch {
          // Try the next selector.
        }
      }

      if (!clicked && !sendButtonEnabled && !settled && !page.isClosed()) {
        // The composer never accepted the typed text (React state did not
        // register the fill, or an overlay keeps the button disabled).
        // Pressing Enter would only insert a newline into a dead composer;
        // reload instead and classify the failure for the final error.
        console.warn(
          `⏱️  [Playwright] Send button never enabled for ${accountId} (attempt ${attempt}); reloading`,
        );
        lastFailureHint = "send button never enabled after typing";
        lastAttemptInputMissing = true;
        retriggerRequested = true;
        wakeTrigger();
        return;
      }

      if (!clicked && !settled && !page.isClosed()) {
        await page.keyboard.press("Enter");
      }

      armTriggerGrace(attempt);
    };

    /** Park until the interception asks for another send, or the capture ends. */
    const waitForRetrigger = () =>
      new Promise<void>((wake) => {
        if (settled || retriggerRequested) {
          wake();
          return;
        }
        wakeTriggerLoop = wake;
      });

    const runTriggerLoop = async () => {
      for (
        let attempt = 1;
        attempt <= HEADER_CAPTURE_TRIGGER_ATTEMPTS;
        attempt++
      ) {
        retriggerRequested = false;
        // Driving a send is not the grace window: restore the overall budget
        // so the previous attempt's grace timer cannot expire mid-typing.
        armOverallDeadline();

        try {
          // Navigate on the first attempt, or reload when attempt 2+ produced
          // no request (indicating a stuck page/challenge that needs a fresh load).
          // Attempt 2 preserves the page from attempt 1 so the bx SDK that just
          // finished initializing in the background is not thrown away.
          // A missing chat input is the exception: the page never rendered the
          // chat UI, so there is no warm SDK state to protect and only a fresh
          // load can recover it.
          const needReload =
            lastAttemptInputMissing ||
            (lastAttemptGraceTimedOut && attempt >= 3);
          if (attempt === 1 || needReload) {
            lastAttemptGraceTimedOut = false;
            lastAttemptInputMissing = false;
            await openChatPage(needReload);
          }
          if (settled) return;
          await triggerSend(attempt);
        } catch (error) {
          console.warn(
            `❌ [Playwright] Error triggering header capture for ${accountId}: ${getErrorMessage(error)}`,
          );
          settle(
            captureFailure(
              error instanceof Error
                ? error
                : new Error(`Header capture failed for ${accountId}`),
            ),
          );
          return;
        }

        if (settled) return;
        await waitForRetrigger();
        if (settled) return;
        if (lastAttemptGraceTimedOut && !headersCaptured) {
          const diag = await collectCaptureStuckDiagnostics(page).catch(
            () => null,
          );
          if (diag) {
            console.warn(
              `🧭 [Playwright] Header capture stuck diagnostics for ${accountId} (attempt ${attempt}): url=${diag.urlPath} title=${JSON.stringify(diag.title)} modals=${JSON.stringify(diag.modals)} composerLen=${diag.composerValueLength} sendDisabled=${diag.sendDisabled}`,
            );
          }
        }
        if (remainingBudgetMs() <= 0) break;
      }

      // Distinguish between "requests fired but lacked bx headers" and "no
      // request fired at all" so the caller gets an actionable diagnosis.
      settle(
        captureFailure(
          sawIncompleteHeaders
            ? incompleteHeadersError()
            : new Error(`Header capture timed out for ${accountId}`),
        ),
      );
    };

    armOverallDeadline();

    void page
      .route("**/api/v2/chat/completions*", routeHandler)
      .then(async () => {
        routeRegistered = true;
        if (typeof (page as any).on === "function") {
          try {
            page.on("response", onChatsNewResponse);
            chatsNewObserverRegistered = true;
          } catch {}
        }
        if (settled) {
          cleanupRoute();
          return;
        }

        await runTriggerLoop();
      })
      .catch((error) => {
        console.warn(
          `[Playwright] Error registering header capture route: ${getErrorMessage(error)}`,
        );
        settle(
          error instanceof Error
            ? error
            : new Error(`Header capture route registration failed for ${accountId}`),
        );
      });
    });
  } finally {
    await cleanupRoute();
  }
}
type CookieSnapshot = Awaited<ReturnType<BrowserContext["cookies"]>>;
/**
 * Fetch the account context cookies once. The snapshot feeds every validity
 * check and the cookie string build, avoiding repeated CDP round-trips.
 */
async function getCookieSnapshot(
  accountId: string,
): Promise<CookieSnapshot | null> {
  const context = accountContexts.get(accountId);
  if (!context) return null;

  try {
    return await withTimeout(
      context.cookies(),
      config.timeouts.page,
      `Cookie snapshot timed out for ${accountId}`,
    );
  } catch {
    return null;
  }
}

/**
 * Check whether a raw cookie header string contains a valid, non-empty auth token.
 */
export function hasValidAuthToken(cookieHeader?: string): boolean {
  if (!cookieHeader || typeof cookieHeader !== "string") return false;
  const match = cookieHeader.match(/(?:^|;\s*)token=([^;]+)/);
  if (!match || !match[1]) return false;
  const value = match[1].trim();
  if (
    value === "" ||
    value === '""' ||
    value === "''" ||
    value === "null" ||
    value === "undefined"
  ) {
    return false;
  }
  return true;
}

export function parseCookiesForBrowser(cookieHeader: string): Array<{ name: string; value: string; domain: string; path: string; expires: number }> {
  if (!cookieHeader) return [];
  const pairs = cookieHeader.split(";").map((s) => s.trim()).filter(Boolean);
  const result: Array<{ name: string; value: string; domain: string; path: string; expires: number }> = [];
  const expires = Math.floor(Date.now() / 1000) + 3600 * 24 * 365;
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx !== -1) {
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (name) {
        result.push({
          name,
          value,
          domain: ".qwen.ai",
          path: "/",
          expires,
        });
      }
    }
  }
  return result;
}

/**
 * Check if the auth token cookie is still valid.
 * Used to skip unnecessary header recaptures when the token is still fresh.
 * Inspects the JWT exp claim when present rather than relying on cookie Max-Age.
 * Returns true if the token cookie exists and is not expired.
 */
export function isAuthTokenValidFrom(
  cookies: CookieSnapshot,
  safetyMarginMs = 5 * 60 * 1000,
): boolean {
  const tokenCookie = cookies.find(
    (c) =>
      c.name === "token" && (c.domain === ".qwen.ai" || c.domain === "qwen.ai"),
  );

  if (
    !tokenCookie ||
    !tokenCookie.value ||
    tokenCookie.value.trim() === "" ||
    tokenCookie.value.trim() === '""'
  ) {
    return false;
  }

  // If the token is a JWT, check its exp claim rather than the 1-year cookie Max-Age
  const jwtExpSec = parseJwtExpiry(tokenCookie.value);
  if (typeof jwtExpSec === "number" && Number.isFinite(jwtExpSec)) {
    const expMs = jwtExpSec * 1000;
    return expMs > Date.now() + safetyMarginMs;
  }

  // Session cookie (expires = -1) is valid as long as browser is open
  if (tokenCookie.expires === -1) return true;

  // Opaque token fallback: check cookie expiration with safety margin
  const expiresAt = tokenCookie.expires * 1000;
  return expiresAt > Date.now() + safetyMarginMs;
}

/**
 * Check if the shortest-lived cookie (acw_tc) is still valid.
 * This is the 24-min cookie that gates some requests.
 */
function isShortestCookieValidFrom(cookies: CookieSnapshot): boolean {
  const acwCookie = cookies.find(
    (c) => c.name === "acw_tc" && c.domain.includes("qwen.ai"),
  );

  if (!acwCookie) return true; // If missing, assume OK (will be refreshed by browser)

  if (acwCookie.expires === -1) return true;

  const expiresAt = acwCookie.expires * 1000;
  return expiresAt > Date.now() + 60 * 1000; // 1-min safety margin
}

async function refreshHeadersInternal(
  accountId: string,
  timeoutMs = config.timeouts.headers,
  forceReauth = false,
): Promise<void> {
  const cache = getHeaderCache(accountId);
  if (cache.refreshInProgress) return;

  touchAccountActivity(accountId);
  cache.refreshInProgress = true;
  const boundedTimeoutMs = Math.max(1_000, timeoutMs);
  try {
    // Check if session is expired before capturing headers
    const page = accountPages.get(accountId);
    let reauthExecuted = false;
    if (page) {
      const executeReauth = async () => {
        console.warn(
          `⚠️  [Playwright] Session expired or forced re-auth for ${accountId}, re-authenticating...`,
        );
        const { getAccountCredentials } = await import("../core/accounts.ts");
        const creds = getAccountCredentials(accountId);
        if (creds && creds.email && creds.password) {
          const ok = await loginToQwen(accountId, creds.email, creds.password);
          cookieCaches.delete(accountId);
          if (!ok || !(await isPageLoggedIn(page, 5_000))) {
            unmarkAccountHeadersReady(accountId);
            throw new Error(
              `Re-login for ${accountId} did not restore an authenticated session`,
            );
          }
          reauthExecuted = true;
        } else {
          unmarkAccountHeadersReady(accountId);
          throw new Error(
            `No credentials available for re-login of ${accountId}`,
          );
        }
      };

      if (forceReauth) {
        // Try silent token refresh first using the 30-day refresh_token or direct API signin!
        const refreshed = await refreshAccountToken(accountId);
        if (refreshed.success) {
          return;
        }
        await executeReauth();
      } else {
        try {
          const currentUrl = typeof page.url === "function" ? page.url() : "";
          const needsNavigation =
            !currentUrl.startsWith(qwenOrigin()) ||
            currentUrl.includes("/auth") ||
            currentUrl.includes("/login") ||
            currentUrl.includes("_____tmd_____");

          if (needsNavigation) {
            await page.goto(qwenUrl("/"), {
              waitUntil: "domcontentloaded",
              timeout: Math.min(
                config.timeouts.navigation,
                boundedTimeoutMs,
                SESSION_PROBE_NAVIGATION_TIMEOUT_MS,
              ),
            });
            await sleep(2000);
          }

          const url = typeof page.url === "function" ? page.url() : "";
          const isAuthUrl = url.includes("auth") || url.includes("login");
          if (isAuthUrl) {
            const refreshed = await refreshAccountToken(accountId);
            if (!refreshed.success) {
              await executeReauth();
            }
          }
        } catch (navErr) {
          console.warn(
            `[Playwright] Navigation check failed during refresh for ${accountId}:`,
            (navErr as Error).message,
          );
          if (await isPageLoggedIn(page, 3000)) {
            // Still authenticated despite navigation timeout; do not escalate to slow form re-auth
          } else {
            // Try silent in-page token refresh before executing full form login
            const refreshed = await refreshAccountToken(accountId);
            if (!refreshed.success) {
              await executeReauth();
            }
          }
        }
      }

      // Fast refresh completion: if required anti-bot tokens are already cached,
      // refresh cookies directly without running slow UI typing interception.
      if (hasRequiredQwenHeaders(cache.headers)) {
        const liveCookies = await page.context().cookies();
        if (liveCookies.some((c) => c.name === "token")) {
          const cookieStr = liveCookies.map((c) => `${c.name}=${c.value}`).join("; ");
          cache.headers.cookie = cookieStr;
          cache.lastRefresh = Date.now();
          markAccountHeadersReady(accountId);
          try {
            const { saveAuthSession } = await import("../core/database.ts");
            const tokenCookie = liveCookies.find((c) => c.name === "token");
            const exp = tokenCookie ? parseJwtExpiry(tokenCookie.value) : undefined;
            let rTok: string | undefined;
            try {
              rTok =
                (await page.evaluate(() => localStorage.getItem("refresh_token") || "")).trim() ||
                undefined;
            } catch {}
            saveAuthSession(accountId, {
              cookie: cookieStr,
              userAgent: cache.headers["user-agent"] || "",
              bxV: cache.headers["bx-v"] || getQwenBxVersion(),
              bxUa: cache.headers["bx-ua"] || "",
              bxUmidtoken: cache.headers["bx-umidtoken"] || "",
              secChUa: cache.headers["sec-ch-ua"] || undefined,
              secChUaMobile: cache.headers["sec-ch-ua-mobile"] || undefined,
              secChUaPlatform: cache.headers["sec-ch-ua-platform"] || undefined,
              version: cache.headers["version"] || undefined,
              tokenExpiresAt: exp || undefined,
              refreshToken: rTok,
              capturedAt: Date.now(),
            });
          } catch {}
          return;
        }
      }
    }

    const cooldown = getAccountCooldownInfo(accountId);
    if (cooldown?.onCooldown && cooldown.reason === "WafChallenge") {
      throw new Error(
        `Account ${accountId} is in WafChallenge quarantine; skipping header recapture`,
      );
    }

    await captureQwenHeaders(accountId, undefined, boundedTimeoutMs);

    // Best-effort restore: if header capture left the tab on a punish/auth URL,
    // return to the canonical chat home without reloading an already-clean Qwen page.
    const capturedPage = accountPages.get(accountId);
    if (capturedPage && !capturedPage.isClosed()) {
      try {
        const currentUrl = new URL(capturedPage.url());
        if (
          currentUrl.origin !== qwenOrigin() ||
          currentUrl.pathname.includes("/auth") ||
          currentUrl.pathname.includes("/login") ||
          currentUrl.pathname.includes("_____tmd_____")
        ) {
          await capturedPage.goto(qwenUrl("/"), {
            waitUntil: "domcontentloaded",
            timeout: Math.min(config.timeouts.navigation, boundedTimeoutMs),
          });
        }
      } catch {
        // Non-fatal: the next normal operation will navigate back.
      }
    }
  } finally {
    touchAccountActivity(accountId);
    cache.refreshInProgress = false;
  }
}

export async function refreshHeaders(
  accountId: string,
  timeoutMs = config.timeouts.headers,
  forceReauth = false,
): Promise<void> {
  const boundedTimeoutMs = Math.max(1_000, timeoutMs);
  const release = await acquireAccountMutex(
    accountId,
    `refresh:${accountId.substring(0, 12)}`,
    boundedTimeoutMs,
  );
  try {
    await refreshHeadersInternal(accountId, timeoutMs, forceReauth);
  } finally {
    release();
  }
}

/**
 * Run work against the account Playwright page under the per-account mutex.
 * Used by captcha recovery so it cannot race header capture / login.
 */
async function ensureAccountPageAvailable(accountId: string): Promise<Page> {
  const inFlightInit = inFlightAccountInits.get(accountId);
  if (inFlightInit) {
    await inFlightInit.catch(() => {});
  }

  let page = accountPages.get(accountId);
  if (page && !page.isClosed()) {
    return page;
  }

  // Under Node.js test suites, preserve strict mock failure contract
  const { isRunningUnderNodeTest } = await import("../core/paths.ts");
  if (isRunningUnderNodeTest()) {
    throw new Error(`Playwright page unavailable for account: ${accountId}`);
  }

  // Lazy boot / recovery: if the account was evicted or in standby, initialize it transparently on demand
  const { getAccountCredentials } = await import("../core/accounts.ts");
  const creds = getAccountCredentials(accountId);
  if (!creds) {
    throw new Error(`Playwright page unavailable for account: ${accountId}`);
  }

  await initPlaywrightForAccount(
    creds,
    config.playwright.headless,
    config.playwright.browser,
  );

  page = accountPages.get(accountId);
  if (!page || page.isClosed()) {
    throw new Error(`Playwright page unavailable for account: ${accountId}`);
  }
  return page;
}

export async function withAccountPage<T>(
  accountId: string,
  fn: (page: Page) => Promise<T>,
  timeoutMs = ACCOUNT_PAGE_OPERATION_TIMEOUT_MS,
  mutexTimeoutMs = PLAYWRIGHT_MUTEX_WAIT_MS,
  recoverOnTimeout = true,
): Promise<T> {
  const page = await ensureAccountPageAvailable(accountId);
  const release = await acquireAccountMutex(
    accountId,
    `page:${accountId.substring(0, 12)}`,
    Math.max(1_000, mutexTimeoutMs),
    recoverOnTimeout,
  );
  try {
    touchAccountActivity(accountId);
    try {
      const result = await withTimeout(
        fn(page),
        Math.max(1_000, timeoutMs),
        `Playwright page operation timed out for ${accountId} after ${Math.max(1_000, timeoutMs)}ms`,
      );
      touchAccountActivity(accountId);
      return result;
    } catch (error) {
      const message = getErrorMessage(error);
      if (
        recoverOnTimeout &&
        message.includes("Playwright page operation timed out")
      ) {
        console.warn(
          `⏱️  [Playwright] Resetting account context after a stuck page operation: ${accountId}`,
        );
        const context = accountContexts.get(accountId);
        if (context) {
          await closePlaywrightContextBestEffort(accountId, context, { skipStorageSave: true });
        }
        cleanupPlaywrightAccountState(accountId);
      }
      throw error;
    }
  } finally {
    release();
  }
}

function isPlaywrightProfileCorruptedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("Target page, context or browser has been closed") ||
    message.includes("Browser has been closed") ||
    message.includes("Target closed") ||
    message.includes("Session closed") ||
    message.includes("Connection closed")
  );
}

async function resetPlaywrightProfileLocked(accountId: string): Promise<void> {
  await closePlaywrightForAccountLocked(accountId);
  const profilePath = getAccountProfilePath(accountId);
  removePlaywrightProfile(profilePath);
  const stateFile2 = path.join(path.dirname(profilePath), `${accountId}_state.json`);
  try { fs.rmSync(stateFile2, { force: true }); } catch {}
}

/**
 * Best-effort removal of a Playwright profile directory.
 *
 * On Windows, `fs.rmSync` can fail with EPERM/EBUSY/Permission denied because
 * the browser process still holds a file lock on the directory. Instead of
 * letting that failure abort the profile-reset/re-init cycle (which used to
 * cascade into a 45s re-init timeout + 300s account cooldown), the locked
 * directory is renamed to a `.stale-*` sibling so a fresh profile can be
 * created on the next init. Never throws.
 *
 * @param rmSyncOverride test hook: replaces `fs.rmSync` to simulate a lock.
 */
export function removePlaywrightProfile(
  profilePath: string,
  rmSyncOverride?: (path: string, opts: { recursive: boolean; force: boolean }) => void,
): void {
  const doRemove =
    rmSyncOverride ??
    ((p: string, opts: { recursive: boolean; force: boolean }) =>
      fs.rmSync(p, opts));
  try {
    doRemove(profilePath, { recursive: true, force: true });
  } catch (error) {
    if (isPlaywrightProfileCorruptedError(error)) return;
    // EPERM / EBUSY: the OS still holds a file lock (Windows). Rename the
    // locked directory out of the way so re-init can create a fresh profile.
    const message =
      error instanceof Error ? error.message : String(error ?? "");
    if (
      message.includes("EPERM") ||
      message.includes("EBUSY") ||
      message.includes("Permission denied")
    ) {
      try {
        const stalePath = `${profilePath}.stale-${Date.now()}`;
        fs.renameSync(profilePath, stalePath);
      } catch {
        // Best effort: re-init will either reuse or fail cleanly.
      }
      return;
    }
    console.warn(
      `[Playwright] Failed to delete profile at ${profilePath}:`,
      getErrorMessage(error),
    );
  }
}

/**
 * Safely prunes transient cache directories (V8 Code Cache, HTTP disk cache,
 * GPU shader cache) from a Playwright Chromium profile directory.
 *
 * Preserves 100% of session and authentication state:
 * - Cookies, Local Storage, IndexedDB, Preferences, Network state.
 *
 * Never throws.
 */
export function prunePlaywrightProfileCaches(profilePath: string): {
  freedBytes: number;
  freedFiles: number;
} {
  const transientDirNames = [
    "Code Cache",
    "Cache",
    "GPUCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
  ];

  let freedBytes = 0;
  let freedFiles = 0;

  try {
    const defaultDir = path.join(profilePath, "Default");
    if (!fs.existsSync(defaultDir)) {
      return { freedBytes, freedFiles };
    }

    for (const dirName of transientDirNames) {
      const targetDir = path.join(defaultDir, dirName);
      if (fs.existsSync(targetDir)) {
        try {
          const countAndRemove = (d: string) => {
            try {
              const entries = fs.readdirSync(d, { withFileTypes: true });
              for (const e of entries) {
                const full = path.join(d, e.name);
                if (e.isDirectory()) {
                  countAndRemove(full);
                } else if (e.isFile()) {
                  try {
                    freedBytes += fs.statSync(full).size;
                    freedFiles++;
                  } catch {}
                }
              }
            } catch {}
          };
          countAndRemove(targetDir);
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {
          // Best-effort: file lock might still linger temporarily
        }
      }
    }
  } catch {
    // Best-effort
  }

  return { freedBytes, freedFiles };
}

/**
 * Prunes transient caches across all profile directories in data/qwen_profiles.
 */
export function pruneAllPlaywrightProfiles(baseDir = getProfilesDir()): {
  totalFreedBytes: number;
  totalFreedFiles: number;
  profilesCleaned: number;
} {
  let totalFreedBytes = 0;
  let totalFreedFiles = 0;
  let profilesCleaned = 0;

  try {
    if (!fs.existsSync(baseDir)) {
      return { totalFreedBytes, totalFreedFiles, profilesCleaned };
    }

    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const profilePath = path.join(baseDir, entry.name);
        const { freedBytes, freedFiles } = prunePlaywrightProfileCaches(profilePath);
        if (freedFiles > 0) {
          totalFreedBytes += freedBytes;
          totalFreedFiles += freedFiles;
          profilesCleaned++;
        }
      }
    }
  } catch {}

  return { totalFreedBytes, totalFreedFiles, profilesCleaned };
}
/**
 * Removes profile directories in data/qwen_profiles that do not belong to any
 * active account configured in the database or environment, plus any lingering
 * .stale-* directories from previous lock renames.
 */
export function cleanupOrphanProfiles(
  baseDir = getProfilesDir(),
  activeAccountIds?: Set<string>,
): {
  removedCount: number;
  freedBytes: number;
} {
  let removedCount = 0;
  let freedBytes = 0;

  try {
    if (!fs.existsSync(baseDir)) {
      return { removedCount, freedBytes };
    }

    const activeIds =
      activeAccountIds ?? new Set(loadAccounts().map((a) => a.id));

    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const isStale = entry.name.includes(".stale-");
      const isOrphan = !isStale && !activeIds.has(entry.name);

      if (isStale || isOrphan) {
        const targetPath = path.join(baseDir, entry.name);
        try {
          let bytes = 0;
          const countSize = (d: string) => {
            try {
              const subEntries = fs.readdirSync(d, { withFileTypes: true });
              for (const e of subEntries) {
                const full = path.join(d, e.name);
                if (e.isDirectory()) countSize(full);
                else if (e.isFile()) {
                  try { bytes += fs.statSync(full).size; } catch {}
                }
              }
            } catch {}
          };
          countSize(targetPath);
          removePlaywrightProfile(targetPath);
          if (!fs.existsSync(targetPath)) {
            removedCount++;
            freedBytes += bytes;
          }
        } catch {}
      }
    }
  } catch {}

  return { removedCount, freedBytes };
}

const PROFILE_RESET_TIMEOUT_MS = Math.max(90_000, config.timeouts.headers);

export async function refreshHeadersWithProfileReset(
  accountId: string,
): Promise<void> {
  let account: QwenAccount | null = null;

  const release = await acquireAccountMutex(
    accountId,
    `profile-reset:${accountId.substring(0, 12)}`,
  );
  try {
    await resetPlaywrightProfileLocked(accountId);
    const accounts = await import("../core/accounts.ts");
    account = accounts.getAccountCredentials(accountId) ?? null;
    if (!account) {
      throw new Error(`Account ${accountId} not found during profile reset`);
    }
  } finally {
    release();
  }

  await withTimeout(
    initPlaywrightForAccount(account),
    PROFILE_RESET_TIMEOUT_MS,
    `Playwright re-initialization timed out after ${PROFILE_RESET_TIMEOUT_MS}ms`,
  ).catch(async (error) => {
    await closePlaywrightForAccount(accountId).catch(() => {});
    throw error;
  });
}

export function schedulePlaywrightProfileReset(accountId: string): void {
  if (closingAllPlaywright || profileResetQueue.has(accountId)) return;

  const resetPromise = profileResetChain
    .catch(() => {})
    .then(async () => {
      if (closingAllPlaywright) return;
      await refreshHeadersWithProfileReset(accountId);
    })
    .catch((error) => {
      console.warn(
        `[Playwright] Queued profile reset failed for ${accountId}: ${getErrorMessage(error)}`,
      );
    })
    .finally(() => {
      profileResetQueue.delete(accountId);
    });

  profileResetQueue.set(accountId, resetPromise);
  profileResetChain = resetPromise.then(
    () => undefined,
    () => undefined,
  );
}

// ─── Keep Alive ───────────────────────────────────────────────────────────────

export function getActivePlaywrightAccountIds(): string[] {
  return Array.from(accountPages.keys());
}

export function getIdlePlaywrightAccountIds(idleMs: number): string[] {
  const now = Date.now();
  return Array.from(accountPages.keys()).filter((accountId) => {
    if (isAccountServingStream(accountId)) return false;
    const mutex = accountMutexes.get(accountId);
    if (!mutex?.isIdle()) return false;
    const lastActivity = lastAccountActivity.get(accountId) ?? 0;
    return now - lastActivity >= idleMs;
  });
}

/**
 * Order context-eviction candidates so the MOST valuable contexts survive.
 * Pure ordering: unranked accounts first, then ranked accounts from LOWEST to
 * HIGHEST priority, then oldest activity. The priority file is kept in
 * "most recently successful first" order (markAccountSuccessful moves the
 * account to the top), so the accounts actually being used stay warm instead
 * of the last-created ones from the warmup (which previously made the FIRST
 * used account pay a ~12s context recreation).
 */
export function orderContextsForEviction(
  accountIds: string[],
  priorityRank: (id: string) => number | undefined,
  activity: (id: string) => number,
): string[] {
  return [...accountIds].sort((a, b) => {
    const rankA = priorityRank(a) ?? Number.MAX_SAFE_INTEGER;
    const rankB = priorityRank(b) ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankB - rankA; // lowest priority first
    return (activity(a) ?? 0) - (activity(b) ?? 0); // oldest activity first
  });
}

function priorityOrderForEviction(accountIds: string[]): string[] {
  const ranked = getAccountsByPriority(accountIds.map((id) => ({ id })));
  const rank = new Map<string, number>();
  for (const [index, account] of ranked.entries()) {
    // Accounts currently on cooldown (RateLimited / MembershipLimit / WafChallenge)
    // cannot serve traffic and must be evicted before any healthy warm account.
    if (getAccountCooldownInfo(account.id)) {
      rank.set(account.id, Number.MAX_SAFE_INTEGER);
    } else {
      rank.set(account.id, index);
    }
  }
  return orderContextsForEviction(
    accountIds,
    (id) => rank.get(id),
    (id) => lastAccountActivity.get(id) ?? 0,
  );
}

export async function closeIdlePlaywrightAccounts(
  idleMs: number,
): Promise<number> {
  if (idleMs <= 0) return 0;

  const maxActiveContexts = config.playwright.maxActiveContexts;

  // With an active-context limit, preserve at least that many warm contexts
  // so one account remains ready for immediate use.
  if (maxActiveContexts > 0 && accountPages.size <= maxActiveContexts) {
    return 0;
  }

  const candidates = priorityOrderForEviction(
    getIdlePlaywrightAccountIds(idleMs),
  ).map((accountId) => ({
    accountId,
    lastActivity: lastAccountActivity.get(accountId) ?? 0,
  }));

  let closed = 0;
  for (const candidate of candidates) {
    if (maxActiveContexts > 0 && accountPages.size <= maxActiveContexts) {
      break;
    }

    // Re-checked per account: closing the previous one is awaited, and a
    // request can have claimed this account in the meantime.
    if (isAccountServingStream(candidate.accountId)) continue;

    const mutex = accountMutexes.get(candidate.accountId);
    if (!mutex?.isIdle()) continue;

    await closePlaywrightForAccount(candidate.accountId).catch((error) => {
      console.warn(
        `[Playwright] Failed to close idle context for ${candidate.accountId}: ${getErrorMessage(error)}`,
      );
    });
    closed++;
  }
  return closed;
}

/**
 * Close idle browser contexts until the number of active contexts is within
 * PLAYWRIGHT_MAX_ACTIVE_CONTEXTS. Never closes a context whose account mutex
 * is busy, so active streams are preserved.
 */
export async function evictIdlePlaywrightContextsToLimit(
  targetLimit?: number,
): Promise<number> {
  const configuredMax = config.playwright.maxActiveContexts;
  if (configuredMax <= 0) return 0;
  const max = targetLimit !== undefined ? Math.max(0, targetLimit) : configuredMax;
  if (accountPages.size <= max) return 0;

  const candidates = priorityOrderForEviction(
    Array.from(accountPages.keys()).filter((accountId) => {
      if (isAccountServingStream(accountId)) return false;
      // A request may hold a stream lease while still acquiring the page mutex
      // (pre-stream setup). Closing that context would fail the request even
      // though the mutex still looks idle, so treat any lease as "in use".
      if (hasActiveAccountLease(accountId)) return false;
      const mutex = accountMutexes.get(accountId);
      return mutex?.isIdle();
    }),
  ).map((accountId) => ({
    accountId,
    mutex: accountMutexes.get(accountId),
    lastActivity: lastAccountActivity.get(accountId) ?? 0,
  }));

  let closed = 0;
  for (const candidate of candidates) {
    if (accountPages.size <= max) break;
    if (isAccountServingStream(candidate.accountId)) continue;
    if (hasActiveAccountLease(candidate.accountId)) continue;
    const mutex = accountMutexes.get(candidate.accountId);
    if (!mutex?.isIdle()) continue;

    await closePlaywrightForAccount(candidate.accountId).catch((error) => {
      console.warn(
        `[Playwright] Failed to evict idle context for ${candidate.accountId}: ${getErrorMessage(error)}`,
      );
    });
    closed++;
  }

  return closed;
}

export async function keepAlivePlaywrightAccount(
  accountId: string,
): Promise<boolean> {
  // The keep-alive navigates the same page the renderer is streaming from, so
  // a mid-flight account must be skipped for the same reason it must not be
  // closed: the free mutex does not mean the page is free.
  if (isAccountServingStream(accountId)) return false;

  const mutex = accountMutexes.get(accountId);
  if (!mutex?.isIdle()) return false;

  const lastActivity = lastAccountActivity.get(accountId) ?? 0;
  if (Date.now() - lastActivity < config.sessionKeeper.idleMs) return false;

  const release = await mutex
    .acquire(2_000, `keepalive:${accountId.substring(0, 12)}`)
    .catch(() => null);
  if (!release) return false;

  try {
    const keepAlivePromise = (async (): Promise<boolean> => {
      const page = accountPages.get(accountId);
      if (!page || page.isClosed()) return false;

      const now = Date.now();
      const currentUrl = page.url();

      // Proactive session check: if token expires within 5 minutes, refresh in-page silently using refreshAccountToken
      const lastRefreshAttempt = lastProactiveTokenRefresh.get(accountId) ?? 0;
      const cookie = await getCookies(accountId, true);
      if (cookie && isTokenExpiringSoon(cookie, 5) && now - lastRefreshAttempt > 60_000) {
        lastProactiveTokenRefresh.set(accountId, now);
        logger.debug(
          `[SessionKeeper] Account ${accountId} access token expiring soon (<5m); silently refreshing...`,
        );
        const res = await refreshAccountToken(accountId);
        if (res.success) {
          lastKeepAliveNavigation.set(accountId, now);
          touchAccountActivity(accountId);
          return true;
        }
        logger.warn(
          `[SessionKeeper] Failed to silently refresh expiring token for ${accountId}: ${res.error || "unknown error"}`,
        );
      }

      const lastNavigation = lastKeepAliveNavigation.get(accountId) ?? 0;
      const shouldNavigate =
        !currentUrl.startsWith(qwenOrigin()) ||
        now - lastNavigation > config.sessionKeeper.navigationIntervalMs;

      if (shouldNavigate) {
        await page.goto(qwenUrl("/"), {
          waitUntil: "domcontentloaded",
          timeout: Math.min(config.timeouts.navigation, 20_000),
        });
        lastKeepAliveNavigation.set(accountId, now);
      } else {
        await subtlePageActivity(page);
      }

      touchAccountActivity(accountId);
      return true;
    })();

    return await withTimeout<boolean>(
      keepAlivePromise,
      25_000,
      `Keepalive operation timed out for ${accountId}`,
    );
  } finally {
    release();
  }
}

// ─── Cleanup ──────────────────────────────────────────────────────────────────

/**
 * A renderer crash ("page.evaluate: Target crashed") or browser death leaves
 * a zombie account entry: page.isClosed() can stay false while every page
 * operation fails, so the account would keep failing until something else
 * clears the maps. Forget the state (and best-effort close) on death so the
 * next use re-initializes cleanly — the same proven path as an evicted context.
 */
export function installContextDeathHandlers(
  accountId: string,
  context: BrowserContext,
  page: Page,
): void {
  const onDeath = (): void => {
    cleanupPlaywrightAccountState(accountId);
    void closePlaywrightContextBestEffort(accountId, context, { skipStorageSave: true }).catch(() => {});
  };
  context.on("close", onDeath);
  page.on("crash", onDeath);
}

function cleanupPlaywrightAccountState(accountId: string): void {
  accountContexts.delete(accountId);
  accountPages.delete(accountId);
  headerCaches.delete(accountId);
  cookieCaches.delete(accountId);
  lastAccountActivity.delete(accountId);
  lastKeepAliveNavigation.delete(accountId);
  lastProactiveTokenRefresh.delete(accountId);
  refreshTokenFailureBackoff.delete(accountId);
  clearFingerprintCache(accountId);
  // The account's context died/closed — its captured headers are stale or the
  // page is gone, so it must not be selected by the rotation gate until a
  // fresh capture succeeds again.
  unmarkAccountHeadersReady(accountId);
}

async function closePlaywrightContextBestEffort(
  accountId: string,
  context: BrowserContext,
  options?: { skipStorageSave?: boolean },
): Promise<void> {
  if (!options?.skipStorageSave) {
    try {
      if (await hasValidAuthCookie(context)) {
        await saveStorageState(context, accountId);
      }
    } catch {}
  }

  try {
    const pages = context.pages();
    for (const page of pages) {
      if (!page.isClosed()) {
        await (page as any).unrouteAll?.({ behavior: "ignoreErrors" }).catch(() => {});
      }
    }
    await Promise.all(
      pages.map((page) =>
        withTimeout(
          page.close({ runBeforeUnload: false }),
          2_000,
          `Timed out closing page for ${accountId}`,
        ).catch(() => {}),
      ),
    );

    await withTimeout(
      context.close(),
      config.playwright.contextCloseTimeoutMs,
      `Timed out closing Playwright context for ${accountId}`,
    );
  } catch (error) {
    if (!isPlaywrightAlreadyClosedError(error)) {
      console.warn(
        `[Playwright] Failed to close context for ${accountId}: ${getErrorMessage(error)}`,
      );
    }
  }
}

async function closePlaywrightForAccountLocked(
  accountId: string,
): Promise<void> {
  const acctContext = accountContexts.get(accountId);
  try {
    if (acctContext) {
      await closePlaywrightContextBestEffort(accountId, acctContext);
    }
  } finally {
    cleanupPlaywrightAccountState(accountId);
    try {
      const profilePath = getAccountProfilePath(accountId);
      prunePlaywrightProfileCaches(profilePath);
    } catch {}
  }
}

/**
 * True for Playwright rejections that mean "the page/context/browser was
 * closed underneath the operation" — benign races against shutdown/eviction
 * that must not be logged as keep-alive failures.
 */
export function isPlaywrightAlreadyClosedError(error: unknown): boolean {
  if (!error) return false;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && "message" in error
        ? String((error as any).message)
        : String(error);
  return (
    message.includes("Target page, context or browser has been closed") ||
    message.includes("Browser has been closed") ||
    message.includes("Target closed") ||
    message.includes("Target crashed") ||
    message.includes("Page crashed") ||
    message.includes("Assertion error") ||
    message.includes("Cannot find parent object") ||
    message.includes("Connection closed") ||
    message.includes("session closed") ||
    message.includes("Session closed") ||
    message.includes("Network.setCacheDisabled") ||
    message.includes("Protocol error")
  );
}

export async function closePlaywrightForAccount(
  accountId: string,
): Promise<void> {
  const release = await acquireAccountMutex(
    accountId,
    `close:${accountId.substring(0, 12)}`,
  );
  try {
    await closePlaywrightForAccountLocked(accountId);
  } finally {
    release();
  }
}

// WAF hard-block contingency: after the fingerprint seed rotates, drop the
// anti-bot cookies the WAF issued to the old device and close the context so the
// next use re-initializes clean. Without the cookie purge the profile directory
// hands the new identity the old device's punish state — a rotation that the
// WAF cannot see. Auth cookies (`token`, `refresh_token`, session ids) are
// deliberately preserved: the capture must stay authenticated.
setWafContextResetListener(async (accountId: string) => {
  const resetContext = accountContexts.get(accountId);
  const hasPage = accountPages.has(accountId);
  if (!resetContext && !hasPage) return;
  try {
    if (resetContext) {
      // Playwright types clearCookies() as void even though the CDP call
      // resolves with the number of cookies removed; the count is only used for
      // the log line, so an unknown value is fine.
      const removed = (await resetContext.clearCookies({
        name: WAF_DEVICE_COOKIE_PATTERN,
      })) as unknown as number | undefined;
      if (typeof removed === "number" && removed > 0) {
        console.warn(
          `[Playwright] WAF reset cleared ${removed} device cookie(s) for ${accountId}`,
        );
      }
    }
    if (hasPage) await closePlaywrightForAccount(accountId);
  } catch (error: unknown) {
    console.warn(
      `[Playwright] WAF context reset failed for ${accountId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
});

// Banner/device pairs minted under the old fingerprint are rejected outright,
// and a lost rotation salt resurrects the flagged identity after a restart.
setWafIdentityStore({
  async invalidateAntiBotHeaders(accountId: string) {
    const { clearAuthSessionAntiBotHeaders } = await import("../core/database.ts");
    clearAuthSessionAntiBotHeaders(accountId);
    headerCaches.delete(accountId);
    unmarkAccountHeadersReady(accountId);
  },
  async saveFingerprintRotation(accountId: string, salt: number) {
    const { saveFingerprintRotation } = await import("../core/database.ts");
    saveFingerprintRotation(accountId, salt);
  },
  async listFingerprintRotations() {
    const { listFingerprintRotations } = await import("../core/database.ts");
    return listFingerprintRotations();
  },
});

export async function closeAllPlaywright(): Promise<void> {
  closingAllPlaywright = true;
  try {
    const accountIds = Array.from(
      new Set([
        ...accountContexts.keys(),
        ...accountPages.keys(),
        ...headerCaches.keys(),
        ...cookieCaches.keys(),
        ...lastAccountActivity.keys(),
      ]),
    );
    for (const accountId of accountIds) {
      await closePlaywrightForAccount(accountId);
    }
    if (sharedBrowser && sharedBrowser.isConnected()) {
      await sharedBrowser.close().catch(() => {});
      sharedBrowser = null;
    }
  } finally {
    closingAllPlaywright = false;
  }
}

// ─── Status ───────────────────────────────────────────────────────────────────

export function isPlaywrightInitialized(accountId: string): boolean {
  return accountPages.has(accountId);
}

export function isPlaywrightInitializing(accountId: string): boolean {
  return inFlightAccountInits.has(accountId);
}

export function isAccountRecentlyActive(
  accountId: string,
  maxIdleMs = 300_000,
): boolean {
  const last = lastAccountActivity.get(accountId) ?? 0;
  return last > 0 && Date.now() - last < maxIdleMs;
}

/**
 * Register an account as if it had been initialized, with a chosen last
 * activity timestamp. Lets the idle/keep-alive selection be exercised without
 * launching a browser; the mutex is materialized because an account without
 * one is never selected. For tests only.
 */
export function registerPlaywrightAccountForTests(
  accountId: string,
  page: Page,
  lastActivityAt: number,
): void {
  getAccountMutex(accountId);
  accountPages.set(accountId, page);
  lastAccountActivity.set(accountId, lastActivityAt);
}

export function unregisterPlaywrightAccountForTests(accountId: string): void {
  accountPages.delete(accountId);
  accountContexts.delete(accountId);
  lastAccountActivity.delete(accountId);
}

// ─── Token TTL Diagnostics ───────────────────────────────────────────────────

export interface CookieDiagnostic {
  name: string;
  domain: string;
  category: "auth" | "anti-fraud" | "tracking" | "other";
  expiresAt: number | null; // epoch seconds, null = session cookie
  expiresInMin: number | null; // minutes until expiry, null = session
  isExpired: boolean;
  isSession: boolean;
}

export interface HeaderDiagnostic {
  accountId: string;
  hasHeaders: boolean;
  headerAgeMin: number;
  headersTtlMin: number;
  refreshThresholdMin: number;
  refreshInProgress: boolean;
}

function cookieCategory(name: string): CookieDiagnostic["category"] {
  const n = name.toLowerCase();
  if (n.includes("token") || n.includes("session") || n.includes("auth")) return "auth";
  if (n.includes("umid") || n.includes("baxia") || n.includes("_m_h5")) return "anti-fraud";
  if (n.includes("cna") || n.includes("isg") || n.includes("_uab_")) return "tracking";
  return "other";
}

/**
 * Get diagnostic info about cookie lifetimes and header cache state.
 * Useful for determining the real TTL of Qwen tokens.
 */
export async function getTokenDiagnostics(
  accountId?: string,
): Promise<{
  cookies: CookieDiagnostic[];
  headers: HeaderDiagnostic[];
  summary: {
    totalCookies: number;
    sessionCookies: number;
    shortestTtlMin: number | null;
    shortestTtlCookie: string | null;
  };
}> {
  const targetAccounts = accountId
    ? [accountId]
    : Array.from(accountContexts.keys());
  const allCookies: CookieDiagnostic[] = [];
  const headerDiags: HeaderDiagnostic[] = [];

  for (const accId of targetAccounts) {
    const context = accountContexts.get(accId);
    if (!context) continue;

    // Get cookies
    try {
      const cookies = await context.cookies();
      const now = Date.now();

      for (const cookie of cookies) {
        const isSession = cookie.expires === -1;
        const expiresAt = isSession ? null : cookie.expires;
        const expiresInMin = isSession
          ? null
          : Math.round((cookie.expires * 1000 - now) / 60000);

        allCookies.push({
          name: cookie.name,
          domain: cookie.domain.replace(/^\./, ""),
          category: cookieCategory(cookie.name),
          expiresAt,
          expiresInMin,
          isExpired: !isSession && cookie.expires * 1000 < now,
          isSession,
        });
      }
    } catch {
      // Context may be closing
    }

    // Get header cache info
    const cache = headerCaches.get(accId);
    if (cache) {
      const ageMin = Math.round((Date.now() - cache.lastRefresh) / 60000);
      headerDiags.push({
        accountId: accId,
        hasHeaders: !!cache.headers["bx-ua"],
        headerAgeMin: ageMin,
        headersTtlMin: Math.round(HEADER_CACHE_TTL / 60000),
        refreshThresholdMin: Math.round((HEADER_CACHE_TTL * HEADER_REFRESH_THRESHOLD) / 60000),
        refreshInProgress: cache.refreshInProgress,
      });
    }
  }

  // Find shortest TTL among persistent cookies
  const persistentCookies = allCookies.filter(c => !c.isSession && !c.isExpired);
  const shortest = persistentCookies.length > 0
    ? persistentCookies.reduce((min, c) =>
        (c.expiresInMin ?? Infinity) < (min.expiresInMin ?? Infinity) ? c : min
      )
    : null;

  return {
    cookies: allCookies.sort((a, b) => {
      if (a.isSession && !b.isSession) return 1;
      if (!a.isSession && b.isSession) return -1;
      return (a.expiresInMin ?? Infinity) - (b.expiresInMin ?? Infinity);
    }),
    headers: headerDiags,
    summary: {
      totalCookies: allCookies.length,
      sessionCookies: allCookies.filter(c => c.isSession).length,
      shortestTtlMin: shortest?.expiresInMin ?? null,
      shortestTtlCookie: shortest?.name ?? null,
    },
  };
}
