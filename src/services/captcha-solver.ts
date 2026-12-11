import type { Frame, Locator, Page } from "patchright";
import { humanDrag, sleep } from "./human-behavior.ts";


export const BAXIA_DIALOG_SELECTOR = ".baxia-dialog";
export const BAXIA_CONTENT_SELECTOR = "#baxia-dialog-content";

const CAPTCHA_EVENT_EMOJI: Record<string, string> = {
  dialog_detected: "🛡️",
  challenge_opened: "🚪",
  challenge_reload: "🔄",
  recovery_skipped: "⏭️",
  watcher_exhausted: "⏭️",
  iframe_found: "🖼️",
  challenge_detected: "🧩",
  challenge_not_found: "🔎",
  solve_started: "🛠️",
  slider_found: "🎚️",
  attempt_bounds_unavailable: "📍",
  attempt_geometry: "📐",
  attempt_not_solved: "⚠️",
  attempt_failed: "💥",
  slider_not_found: "❌",
  solve_succeeded: "✅",
  solve_failed: "❌",
  recovery_succeeded: "✅",
  recovery_not_solved: "⚠️",
  recovery_failed: "❌",
  aliyun_detected: "🧩",
  connect_detected: "🧩",
  connect_geometry: "📐",
  connect_solve_succeeded: "✅",
  connect_solve_failed: "❌",
  aliyun_offset_failed: "📐",
  aliyun_geometry: "📐",
  aliyun_solve_succeeded: "✅",
  aliyun_solve_failed: "❌",
};

const captchaDebugEnabled = process.env.CAPTCHA_DEBUG === "true";

function formatCaptchaLogValue(value: string | number | boolean): string {
  if (typeof value === "string") {
    return JSON.stringify(value.replace(/\s+/g, " ").slice(0, 160));
  }
  return String(value);
}

export function logBaxiaCaptcha(
  event: string,
  fields: Record<string, string | number | boolean> = {},
  important = false,
): void {
  if (!important && !captchaDebugEnabled) return;

  const suffix = Object.entries(fields)
    .map(([key, value]) => `${key}=${formatCaptchaLogValue(value)}`)
    .join(" ");
  const emoji = CAPTCHA_EVENT_EMOJI[event] ?? "ℹ️";
  const line = `${emoji} [Captcha] ${event}${suffix ? ` | ${suffix}` : ""}`;

  if (important) {
    console.warn(line);
  } else {
    console.log(line);
  }
}

const BAXIA_IFRAME_SELECTORS = [
  `${BAXIA_DIALOG_SELECTOR} ${BAXIA_CONTENT_SELECTOR} iframe`,
  `${BAXIA_CONTENT_SELECTOR} iframe`,
  "iframe#baxia-dialog-content",
  'iframe[src*="_____tmd_____/punish"]',
  'iframe[src*="nocaptcha"]',
] as const;

const BAXIA_DOCUMENT_SELECTORS = [
  "#nocaptcha",
  "#baxia-punish .nc-container",
  "#baxia-punish",
] as const;

/**
 * Kept as a public selector for callers that need to identify a Baxia iframe.
 * The current Baxia page may use #baxia-dialog-content as a container around
 * the iframe, while older versions used the id directly on the iframe.
 */
export const BAXIA_IFRAME_SELECTOR = BAXIA_IFRAME_SELECTORS.join(", ");

const BAXIA_SLIDER_SELECTOR =
  "#nc_1_n1z, .nc_1_n1z, .btn_slide, .nc_iconfont.btn_slide, span[id*=\"_n1z\"], .nc_wrapper .btn_slide, ._nc .btn_slide, .nc-container .btn_slide";
const BAXIA_TRACK_SELECTOR =
  "#nc_1_n1t, .nc_scale, span[id*=\"_n1t\"], .nc_wrapper .nc_scale, ._nc .nc_scale, .nc-container .nc_scale";
const BAXIA_SUCCESS_SELECTOR =
  ".btn_ok, .nc_ok, .nc_success, .nc_result, .nc_wrapper.nc-success, .nc_wrapper.success, [data-nc-lang=\"SUCCESS\"], [data-nc-lang=\"success\"], #nc-loading-circle";
const BAXIA_RELOAD_SELECTOR =
  "#nc_1_refresh1, [id*=\"refresh1\"], .errloading a, .errloading, .nc-container .errloading, .btn_refresh, .clickCaptcha_text .btn_refresh, [data-nc-lang=\"REFRESH\"], a[id*=\"refresh\"]";
/**
 * A challenge served to a background fetch never renders anything: the WAF
 * answers the XHR with the punish document instead of the expected payload, so
 * the solver has no visible slider to drive. The body carries the challenge
 * URL, which the account page can open to make the same challenge visible.
 */
export function extractBaxiaChallengeUrl(
  body: string,
  baseUrl: string,
): string | null {
  if (!body) return null;

  // The URL arrives wrapped in JSON, an HTML attribute or a meta refresh, each
  // with its own escaping. Normalize before matching so one pattern covers all.
  const normalized = body
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/gi, "&");

  const candidates = normalized.match(
    /(?:https?:)?\/\/[^\s"'`\\<>()]*(?:_____tmd_____|x5secdata=)[^\s"'`\\<>()]*|\/[^\s"'`\\<>()]*(?:_____tmd_____|x5secdata=)[^\s"'`\\<>()]*/gi,
  );
  if (!candidates) return null;

  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }

  for (const candidate of candidates) {
    let url: URL;
    try {
      url = new URL(candidate, base);
    } catch {
      continue;
    }
    // The body is attacker-influenced content. Only the Qwen origin itself may
    // be opened in the authenticated account page.
    if (url.protocol !== base.protocol || url.host !== base.host) continue;
    return url.toString();
  }
  return null;
}

export interface BaxiaSolverOptions {
  maxAttempts?: number;
  waitForMs?: number;
  retryDelayMs?: number;
  settleMs?: number;
  sliderTimeoutMs?: number;
  /**
   * Absolute epoch-ms deadline (watcher-owned). Internal waits clamp to the
   * remaining budget and no new physical interaction starts unless the
   * settle+interaction margin fits, so a caller timeout cannot close the
   * page mid-drag.
   */
  deadlineMs?: number;
  /** Watcher-only: detected-failure cycles (with interactions) before giving up. */
  maxCycles?: number;
}

interface BaxiaLocatorContext {
  locator(selector: string): Locator;
}

interface BaxiaChallengeTarget {
  /** Null means the NC document is the top-level document, not an iframe. */
  iframeSelector: string | null;
  locator: Locator;
}

/**
 * Bridges the top-level Aliyun puzzle solver into a Baxia dialog iframe. The
 * dialog iframe can serve the AWSC jigsaw widget instead of the NC slider
 * (same punish document, different widget), so locators must run against the
 * frame locator while image analysis (`evaluate`) must run inside the child
 * frame's document. `frame` is resolved lazily by the solver when absent.
 */
interface AliyunFrameContext {
  locatorContext: BaxiaLocatorContext;
  frame?: Frame | null;
  iframeLocator?: Locator | null;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_SETTLE_MS = 2_000;
const DEFAULT_SLIDER_TIMEOUT_MS = 8_000;

/**
 * Rich internal outcome for one solve cycle. The public boolean APIs stay
 * as-is; the watcher consumes this to tell "no challenge on screen" apart
 * from "challenge detected and failed", which a boolean cannot express.
 */
export type CaptchaSolveOutcome = "solved" | "failed" | "no_challenge" | "aborted";

export interface DetailedCaptchaSolveResult {
  outcome: CaptchaSolveOutcome;
  widget: "baxia" | "aliyun" | "connect" | null;
  attemptsRun: number;
  /** Physical interactions actually performed (drags / tile clicks). */
  interactionsRun: number;
  reason?: string;
}

function noChallengeResult(
  widget: DetailedCaptchaSolveResult["widget"] = null,
): DetailedCaptchaSolveResult {
  return { outcome: "no_challenge", widget, attemptsRun: 0, interactionsRun: 0 };
}

/** humanDrag takes ~1.5-3.5s (approach + steps + dwells); reserve it whole. */
const DRAG_MARGIN_MS = 3_500;

function remainingMs(deadlineMs?: number): number {
  return deadlineMs === undefined ? Number.POSITIVE_INFINITY : deadlineMs - Date.now();
}

function clampToDeadline(ms: number, deadlineMs?: number): number {
  const remaining = remainingMs(deadlineMs);
  return Number.isFinite(remaining) ? Math.max(0, Math.min(ms, remaining)) : ms;
}

/** True when a settle+interaction sequence can still complete by the deadline. */
function hasInteractionMargin(
  deadlineMs: number | undefined,
  settleMs: number,
  interactionMs: number,
): boolean {
  return remainingMs(deadlineMs) > settleMs + interactionMs;
}

/**
 * Aliyun WAF jigsaw challenge used by the sign-in page. It is a separate
 * widget from the Baxia/TMD NC dialog: an embedded block (not an iframe) with
 * a background image, a transparent puzzle piece, and its own slider track.
 */
export const ALIYUN_WAF_CAPTCHA_SELECTOR = "#waf_nc_block";
export const ALIYUN_WAF_CAPTCHA_WIDGET = "#aliyunCaptcha-window-embed";
export const ALIYUN_PUZZLE_BACKGROUND_SELECTOR = "#puzzle-captcha-question-img, #aliyunCaptcha-img, .puzzle-captcha-question-bg img.img";
export const ALIYUN_PUZZLE_PIECE_SELECTOR = ".puzzle-captcha-puzzle img, #aliyunCaptcha-puzzle, #puzzle-captcha-puzzle img";
export const ALIYUN_PUZZLE_SLIDER_SELECTOR = "#puzzle-captcha-btn, .puzzle-captcha-slider .button, #aliyunCaptcha-sliding-slider";
export const ALIYUN_PUZZLE_TRACK_SELECTOR = ".puzzle-captcha-slider, #aliyunCaptcha-sliding-body";
/**
 * Aliyun "connect them in order" click challenge: a strip canvas shows 4
 * target icons in sequence and a 3x3 grid of icon canvases below; the user
 * clicks the matching tiles in strip order. Served on the top-level punish
 * page (and potentially inside the dialog iframe) for higher-risk sessions
 * where a corrupted/stale bx-ua is presented — a third widget shape next to
 * the NC slider and the jigsaw puzzle.
 */
export const CONNECT_CAPTCHA_CONTAINER_SELECTOR = ".connect-captcha-container";
export const CONNECT_QUESTION_CANVAS_SELECTOR = "#connect-question-canvas";
export const CONNECT_TILE_SELECTOR_PREFIX = "#connect-grid-";
const CONNECT_RESULT_SELECTOR = ".connect-captcha-result";
const CONNECT_REFRESH_SELECTOR = "#connect-refresh";
export const CONNECT_CAPTCHA_SELECTORS = [
  CONNECT_CAPTCHA_CONTAINER_SELECTOR,
  CONNECT_QUESTION_CANVAS_SELECTOR,
  `${CONNECT_TILE_SELECTOR_PREFIX}0`,
] as const;

export const ALIYUN_WAF_BLOCK_SELECTORS = [
  ALIYUN_WAF_CAPTCHA_SELECTOR,
  ALIYUN_WAF_CAPTCHA_WIDGET,
  ALIYUN_PUZZLE_SLIDER_SELECTOR,
  ".puzzle-captcha-container",
  ".puzzle-captcha-slider",
  "#captcha-element",
  ".aliyun-captcha",
  "#aliyunCaptcha-sliding-body",
] as const;

interface AliyunPuzzleOffset {
  ok: boolean;
  offsetX?: number;
  naturalWidth?: number;
  bgWidthCss?: number;
  pieceLeftCss?: number;
  targetPieceLeftCss?: number;
  pieceHasTransition?: boolean;
  reason?: string;
}

async function readAliyunPieceLeft(evaluator: Page | Frame): Promise<number | null> {
  if (typeof evaluator.evaluate !== "function") return null;
  return evaluator
    .evaluate((): number | null => {
      const piece = document.querySelector(
        ".puzzle-captcha-puzzle img, #aliyunCaptcha-puzzle, #puzzle-captcha-puzzle img",
      ) as HTMLElement | null;
      if (!piece || typeof piece.getBoundingClientRect !== "function") {
        return null;
      }
      const rect = piece.getBoundingClientRect();
      return typeof rect.left === "number" && isFinite(rect.left)
        ? rect.left
        : null;
    })
    .catch(() => null);
}

async function findVisibleLocatorWithin(
  page: Page,
  selectors: readonly string[],
  timeoutMs: number,
): Promise<{ selector: string; locator: Locator } | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const found = await findVisibleLocator(page, selectors);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(150, Math.max(1, deadline - Date.now())));
  }
}

async function findVisibleLocatorInRoot(
  root: BaxiaLocatorContext,
  selectors: readonly string[],
): Promise<{ selector: string; locator: Locator } | null> {
  for (const selector of selectors) {
    const candidate = root.locator(selector).first();
    if (await isVisible(candidate)) {
      return { selector, locator: candidate };
    }
  }
  return null;
}

/**
 * Resolve the child Frame behind a dialog iframe element so puzzle geometry
 * can be evaluated in the widget's own document. Prefers the exact element
 * handle; falls back to the page's frame list (punish URL first).
 */
async function resolveChallengeFrame(
  page: Page,
  iframeLocator?: Locator | null,
): Promise<Frame | null> {
  try {
    if (iframeLocator && typeof iframeLocator.elementHandle === "function") {
      const handle = await iframeLocator.elementHandle().catch(() => null);
      if (handle && typeof handle.contentFrame === "function") {
        const frame = await handle.contentFrame().catch(() => null);
        if (frame) return frame;
      }
    }
  } catch {}
  try {
    if (typeof page.frames !== "function") return null;
    const main = typeof page.mainFrame === "function" ? page.mainFrame() : null;
    const children = page.frames().filter((f) => f !== main);
    if (children.length === 0) return null;
    const score = (f: Frame): number => {
      let url = "";
      try {
        url = f.url();
      } catch {}
      return /_____tmd_____|punish|nocaptcha|baxia/i.test(url) ? 2 : 1;
    };
    children.sort((a, b) => score(b) - score(a));
    return children[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Wait for whichever widget the dialog iframe actually serves: the NC slider,
 * the AWSC jigsaw, or the connect-order click grid. The inject happens after
 * the iframe appears (the punish document starts with an empty captcha
 * container), so visibility is re-checked between short NC waits instead of
 * burning the whole timeout on a slider selector that may never exist in
 * this widget variant.
 */
async function waitForIframeSliderOrPuzzle(
  frame: BaxiaLocatorContext,
  slider: Locator,
  timeoutMs: number,
): Promise<
  | { kind: "baxia" }
  | { kind: "puzzle"; detected: { selector: string; locator: Locator } }
  | { kind: "connect"; detected: { selector: string; locator: Locator } }
> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const connect = await findVisibleLocatorInRoot(
      frame,
      CONNECT_CAPTCHA_SELECTORS,
    );
    if (connect) return { kind: "connect", detected: connect };

    const puzzle = await findVisibleLocatorInRoot(
      frame,
      ALIYUN_WAF_BLOCK_SELECTORS,
    );
    if (puzzle) return { kind: "puzzle", detected: puzzle };

    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("slider timeout");
    const slice = Math.min(500, remaining);
    const started = Date.now();
    try {
      await slider.waitFor({ state: "visible", timeout: slice });
      return { kind: "baxia" };
    } catch (error) {
      // A rejection well before its slice elapsed is a hard failure (strict
      // mode, closed target), not a still-loading widget — surface it now.
      // A genuine timeout consumes the slice, so keep polling until deadline.
      if (Date.now() - started < slice * 0.5) throw error;
      if (Date.now() >= deadline) throw error;
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
  }
}

async function waitForHidden(locator: Locator, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    if (!(await isVisible(locator))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

const PUZZLE_RESULT_SELECTOR = ".puzzle-captcha-result";
const ALIYUN_SUCCESS_SELECTOR =
  ".verified, #aliyunCaptcha-sliding-slider.ok, .aliyunCaptcha-sliding-text-box.verified, [data-nc-lang='SUCCESS'], .puzzle-captcha-container.success, .puzzle-captcha-result.success";
const ALIYUN_FAILURE_SELECTOR =
  "#aliyunCaptcha-sliding-body.fail, #aliyunCaptcha-sliding-slider.fail, .aliyunCaptcha-sliding-text-box.fail, #aliyunCaptcha-errorTip, .puzzle-captcha-container.fail, .puzzle-captcha-result.fail, .puzzle-captcha-result.error";

function isFailureResultText(text: string): boolean {
  return /fail|error|try\s*again|retry|incorrect|wrong|invalid|timeout|失败|错误|重试|再试|超时/i.test(
    text,
  );
}

function isSuccessResultText(text: string): boolean {
  return /success|passed|verified|complete|通过|成功/i.test(text);
}

async function inspectPuzzleResultState(
  root: BaxiaLocatorContext,
): Promise<"solved" | "failed" | "pending"> {
  if (typeof root.locator !== "function") return "pending";
  const result = root.locator(PUZZLE_RESULT_SELECTOR).first();
  if (!(await isVisible(result))) return "pending";

  const classAttr =
    typeof result.getAttribute === "function"
      ? (await result.getAttribute("class").catch(() => "")) ?? ""
      : "";
  const text =
    typeof result.textContent === "function"
      ? (await result.textContent().catch(() => "")) ?? ""
      : "";

  if (/\b(?:fail|error)\b/i.test(classAttr) || isFailureResultText(text)) {
    return "failed";
  }
  if (/\b(?:success|ok|verified)\b/i.test(classAttr) || isSuccessResultText(text)) {
    return "solved";
  }
  return "pending";
}

async function waitForAliyunSolved(
  root: BaxiaLocatorContext,
  block: Locator,
  timeoutMs: number,
  options: { page?: Page | null; iframeLocator?: Locator | null } = {},
): Promise<boolean> {
  const successLocator = root.locator(ALIYUN_SUCCESS_SELECTOR).first();
  const failureLocator = root.locator(ALIYUN_FAILURE_SELECTOR).first();
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    if (!(await isVisible(block))) return true;
    // Inside a dialog iframe the outer chat page URL never carries the punish
    // marker, so the URL shortcut only applies to a top-level page. There the
    // iframe element itself disappearing is the solved signal instead.
    if (options.iframeLocator && !(await isVisible(options.iframeLocator))) {
      return true;
    }
    try {
      const topPage = options.page;
      if (topPage && typeof topPage.url === "function") {
        const u = topPage.url();
        if (u && !u.includes("_____tmd_____") && !u.includes("punish")) {
          return true;
        }
      }
    } catch {}
    if (await isVisible(successLocator)) return true;
    if (await isVisible(failureLocator)) return false;

    const puzzleState = await inspectPuzzleResultState(root);
    if (puzzleState === "solved") return true;
    if (puzzleState === "failed") return false;

    if (Date.now() >= deadline) return false;
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Locate the hole in the background image using the 2D alpha-contour directional
 * gradient and interior-vs-surround luminance contrast (works identically on
 * both dark-shadow cutouts and bright-white highlight cutouts). Returns the
 * horizontal offset in the image's natural coordinate space.
 */
export async function computeAliyunPuzzleOffset(
  page: Page | Frame,
): Promise<AliyunPuzzleOffset> {
  return page.evaluate(async (): Promise<AliyunPuzzleOffset> => {
    const background = (document.getElementById("puzzle-captcha-question-img") as HTMLImageElement | null) ||
      (document.querySelector("#aliyunCaptcha-img, .puzzle-captcha-question-bg img.img") as HTMLImageElement | null);
    const piece = (document.querySelector(".puzzle-captcha-puzzle img, #aliyunCaptcha-puzzle, #puzzle-captcha-puzzle img") as HTMLImageElement | null);
    if (!background || !piece) {
      return { ok: false, reason: "missing puzzle images" };
    }

    if (
      !background.complete ||
      !piece.complete ||
      !background.naturalWidth ||
      !background.naturalHeight ||
      !piece.naturalWidth ||
      !piece.naturalHeight
    ) {
      let loadFailed = false;
      if (typeof background.addEventListener === "function") {
        background.addEventListener(
          "error",
          () => {
            loadFailed = true;
          },
          { once: true },
        );
      }
      if (typeof piece.addEventListener === "function") {
        piece.addEventListener(
          "error",
          () => {
            loadFailed = true;
          },
          { once: true },
        );
      }
      const deadline = Date.now() + 2_500;
      while (
        !loadFailed &&
        (!background.complete ||
          !piece.complete ||
          !background.naturalWidth ||
          !background.naturalHeight ||
          !piece.naturalWidth ||
          !piece.naturalHeight) &&
        Date.now() < deadline
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      if (loadFailed || !background.complete || !piece.complete) {
        return { ok: false, reason: "puzzle image load error" };
      }
    }

    try {
      const width = background.naturalWidth;
      const height = background.naturalHeight;
      const pieceWidth = piece.naturalWidth;
      const pieceHeight = piece.naturalHeight;
      if (!width || !height || !pieceWidth || !pieceHeight) {
        return { ok: false, reason: "image dimensions unavailable" };
      }

      const backgroundCanvas = document.createElement("canvas");
      // The anti-fingerprinting getImageData noise must not touch the
      // solver's own canvas: a ±1 pixel shift corrupts edge scoring.
      backgroundCanvas.id = "captcha-solver-canvas";
      backgroundCanvas.width = width;
      backgroundCanvas.height = height;
      const backgroundContext = backgroundCanvas.getContext("2d");
      if (!backgroundContext) {
        return { ok: false, reason: "no background context" };
      }

      const pieceCanvas = document.createElement("canvas");
      pieceCanvas.id = "captcha-solver-canvas";
      pieceCanvas.width = pieceWidth;
      pieceCanvas.height = pieceHeight;
      const pieceContext = pieceCanvas.getContext("2d");
      if (!pieceContext) {
        return { ok: false, reason: "no piece context" };
      }

      try {
        backgroundContext.drawImage(background, 0, 0);
      } catch {
        return { ok: false, reason: "background canvas tainted" };
      }
      try {
        pieceContext.drawImage(piece, 0, 0);
      } catch {
        return { ok: false, reason: "puzzle canvas tainted" };
      }

      const backgroundData = backgroundContext.getImageData(
        0,
        0,
        width,
        height,
      ).data;
      const pieceData = pieceContext.getImageData(
        0,
        0,
        pieceWidth,
        pieceHeight,
      ).data;

      let pieceMinX = pieceWidth;
      let pieceMaxX = -1;
      let pieceMinY = pieceHeight;
      let pieceMaxY = -1;
      for (let y = 0; y < pieceHeight; y++) {
        for (let x = 0; x < pieceWidth; x++) {
          if (pieceData[(y * pieceWidth + x) * 4 + 3] > 100) {
            if (x < pieceMinX) pieceMinX = x;
            if (x > pieceMaxX) pieceMaxX = x;
            if (y < pieceMinY) pieceMinY = y;
            if (y > pieceMaxY) pieceMaxY = y;
          }
        }
      }
      const puzzleWidth = pieceMaxX - pieceMinX + 1;
      if (puzzleWidth <= 0) {
        return { ok: false, reason: "empty puzzle piece" };
      }

      let yOffset = 0;
      let initialLeft = 0;
      const bgRect =
        typeof background.getBoundingClientRect === "function"
          ? background.getBoundingClientRect()
          : null;
      const pieceRect =
        typeof piece.getBoundingClientRect === "function"
          ? piece.getBoundingClientRect()
          : null;
      if (
        bgRect &&
        pieceRect &&
        bgRect.width > 0 &&
        bgRect.height > 0 &&
        pieceRect.width > 0
      ) {
        yOffset = (pieceRect.top - bgRect.top) * (height / bgRect.height);
        initialLeft = (pieceRect.left - bgRect.left) * (width / bgRect.width);
      } else {
        const pieceContainer = piece.parentElement;
        if (pieceContainer) {
          const topStyle =
            pieceContainer.style.top ||
            (typeof window !== "undefined" && window.getComputedStyle
              ? window.getComputedStyle(pieceContainer).top
              : "");
          if (topStyle) {
            const parsedTop = parseFloat(topStyle);
            if (!isNaN(parsedTop) && parsedTop > 0) {
              const renderedHeight = background.clientHeight || height;
              const scaleY = renderedHeight > 0 ? height / renderedHeight : 1;
              yOffset = parsedTop * scaleY;
            }
          }
        }
      }

      // Precompute 1-byte opacity grid (avoid nested arrow helpers so tsx/esbuild
      // keepNames never emits `__name(...)` inside browser page.evaluate).
      const alphaMask = new Uint8Array(pieceWidth * pieceHeight);
      for (let py = 0; py < pieceHeight; py++) {
        for (let px = 0; px < pieceWidth; px++) {
          if (pieceData[(py * pieceWidth + px) * 4 + 3] > 100) {
            alphaMask[py * pieceWidth + px] = 1;
          }
        }
      }

      // Extract 2D alpha contour (with inward normals), interior, and narrow surround
      // samples so dark-shadow holes (Sufei punish) and bright cutouts (Aliyun 2.0)
      // both produce a sharp directional peak without distraction by bright clutter.
      const boundary: Array<[number, number, number, number]> = [];
      const interior: Array<[number, number]> = [];
      const surround: Array<[number, number]> = [];
      for (let py = 0; py < pieceHeight; py++) {
        for (let px = 0; px < pieceWidth; px++) {
          const opaque = alphaMask[py * pieceWidth + px] === 1;
          const up = py > 0 && alphaMask[(py - 1) * pieceWidth + px] === 1;
          const down =
            py + 1 < pieceHeight && alphaMask[(py + 1) * pieceWidth + px] === 1;
          const left = px > 0 && alphaMask[py * pieceWidth + (px - 1)] === 1;
          const right =
            px + 1 < pieceWidth && alphaMask[py * pieceWidth + (px + 1)] === 1;

          if (opaque) {
            if (!up || !down || !left || !right) {
              const nx = (right ? 1 : 0) - (left ? 1 : 0);
              const ny = (down ? 1 : 0) - (up ? 1 : 0);
              if (nx !== 0 || ny !== 0) {
                boundary.push([px, py, nx, ny]);
              }
            } else if ((px + py) % 2 === 0) {
              interior.push([px, py]);
            }
          } else if ((px + py) % 3 === 0) {
            const near2 =
              (px >= 2 && alphaMask[py * pieceWidth + (px - 2)] === 1) ||
              (px + 2 < pieceWidth && alphaMask[py * pieceWidth + (px + 2)] === 1) ||
              (py >= 2 && alphaMask[(py - 2) * pieceWidth + px] === 1) ||
              (py + 2 < pieceHeight && alphaMask[(py + 2) * pieceWidth + px] === 1);
            if (near2) {
              surround.push([px, py]);
            }
          }
        }
      }
      if (boundary.length === 0) {
        return { ok: false, reason: "no matching hole edge" };
      }

      const gray = new Float32Array(width * height);
      for (let i = 0; i < width * height; i++) {
        const base = i * 4;
        gray[i] =
          backgroundData[base] * 0.299 +
          backgroundData[base + 1] * 0.587 +
          backgroundData[base + 2] * 0.114;
      }

      let bestLeft = 0;
      let bestScore = 0;
      const minLeft = Math.max(8 - pieceMinX, 0);
      const maxLeft = width - pieceMaxX - 2;
      const yRounded = Math.round(yOffset);
      for (let left = minLeft; left <= maxLeft; left++) {
        let dirEdgeSum = 0;
        let absEdgeSum = 0;
        let edgeSamples = 0;
        for (let i = 0; i < boundary.length; i++) {
          const [px, py, nx, ny] = boundary[i]!;
          const bx = left + px;
          const by = yRounded + py;
          if (bx <= 1 || bx >= width - 2 || by <= 1 || by >= height - 2) {
            continue;
          }
          const gx = gray[by * width + bx + 1] - gray[by * width + bx - 1];
          const gy =
            gray[(by + 1) * width + bx] - gray[(by - 1) * width + bx];
          dirEdgeSum += gx * nx + gy * ny;
          absEdgeSum += Math.abs(gx) + Math.abs(gy);
          edgeSamples++;
        }
        if (edgeSamples === 0) continue;

        let inSum = 0;
        let inCount = 0;
        for (let i = 0; i < interior.length; i++) {
          const [px, py] = interior[i]!;
          const bx = left + px;
          const by = yRounded + py;
          if (bx >= 0 && bx < width && by >= 0 && by < height) {
            inSum += gray[by * width + bx];
            inCount++;
          }
        }

        let outSum = 0;
        let outCount = 0;
        for (let i = 0; i < surround.length; i++) {
          const [px, py] = surround[i]!;
          const bx = left + px;
          const by = yRounded + py;
          if (bx >= 0 && bx < width && by >= 0 && by < height) {
            outSum += gray[by * width + bx];
            outCount++;
          }
        }

        const coherentDir = Math.abs(dirEdgeSum) / edgeSamples;
        const meanIn = inCount > 0 ? inSum / inCount : 0;
        const meanOut = outCount > 0 ? outSum / outCount : 0;
        const contrast =
          inCount > 0 && outCount > 0 ? Math.abs(meanOut - meanIn) : 0;
        const score =
          coherentDir * 2.0 +
          contrast +
          (absEdgeSum / edgeSamples) * 0.25;

        if (score > bestScore) {
          bestScore = score;
          bestLeft = left;
        }
      }

      if (bestScore <= 0) {
        return { ok: false, reason: "no matching hole edge" };
      }
      const bgWidthCss =
        bgRect && bgRect.width > 0 ? bgRect.width : width;
      const pieceLeftCss =
        pieceRect && typeof pieceRect.left === "number" && isFinite(pieceRect.left)
          ? pieceRect.left
          : undefined;
      const targetPieceLeftCss =
        bgRect && bgWidthCss > 0
          ? bgRect.left + (bestLeft * bgWidthCss) / width
          : undefined;
      let pieceHasTransition = false;
      try {
        if (typeof getComputedStyle === "function") {
          for (const el of [piece, piece.parentElement]) {
            if (!el) continue;
            const style = getComputedStyle(el);
            const rawDur = String(style?.transitionDuration || "");
            const parts = rawDur.split(",");
            for (let i = 0; i < parts.length; i++) {
              const s = parts[i]!.trim();
              const ms = s.endsWith("ms")
                ? parseFloat(s)
                : s.endsWith("s")
                  ? parseFloat(s) * 1000
                  : 0;
              if (Number.isFinite(ms) && ms > 20) {
                pieceHasTransition = true;
                break;
              }
            }
            if (pieceHasTransition) break;
          }
        }
      } catch {}
      return {
        ok: true,
        offsetX: Math.max(0, Math.round(bestLeft - initialLeft)),
        naturalWidth: width,
        bgWidthCss,
        pieceLeftCss,
        targetPieceLeftCss,
        pieceHasTransition,
      };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export interface AliyunWafSolverOptions {
  maxAttempts?: number;
  waitForMs?: number;
  retryDelayMs?: number;
  settleMs?: number;
  sliderTimeoutMs?: number;
  /** Absolute epoch-ms deadline; waits clamp to it and drags need settle+drag margin. */
  deadlineMs?: number;
}

/**
 * Solve the Aliyun WAF jigsaw challenge rendered on the sign-in page. The
 * widget is not inside an iframe and its puzzle geometry comes from the two
 * server-supplied images, so the solver locates the hole by image analysis
 * before driving the slider with the same human-like drag as Baxia.
 */
export async function solveAliyunWafCaptchaDetailed(
  page: Page,
  options: AliyunWafSolverOptions = {},
): Promise<DetailedCaptchaSolveResult> {
  const waitForMs = Math.max(0, options.waitForMs ?? 0);
  const detected = await findVisibleLocatorWithin(
    page,
    ALIYUN_WAF_BLOCK_SELECTORS,
    waitForMs,
  );
  if (!detected) return noChallengeResult("aliyun");

  // The same physical-pointer rule as Baxia: two solvers must never
  // interleave drag events on one browser.
  return withCaptchaMouseLock(() =>
    solveAliyunWafCaptchaUnlocked(page, options, detected),
  );
}

export async function solveAliyunWafCaptcha(
  page: Page,
  options: AliyunWafSolverOptions = {},
): Promise<boolean> {
  return (
    (await solveAliyunWafCaptchaDetailed(page, options)).outcome === "solved"
  );
}

async function solveAliyunWafCaptchaUnlocked(
  page: Page,
  options: AliyunWafSolverOptions = {},
  preDetected?: {
    selector: string;
    locator: Locator;
    frameContext?: AliyunFrameContext;
  } | null,
): Promise<DetailedCaptchaSolveResult> {
  const maxAttempts = Math.max(
    1,
    Math.min(5, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
  );
  const settleMs = Math.max(0, options.settleMs ?? DEFAULT_SETTLE_MS);
  const sliderTimeoutMs = Math.max(
    500,
    options.sliderTimeoutMs ?? DEFAULT_SLIDER_TIMEOUT_MS,
  );

  const detected: {
    selector: string;
    locator: Locator;
    frameContext?: AliyunFrameContext;
  } | null =
    preDetected ??
    (await findVisibleLocatorWithin(page, ALIYUN_WAF_BLOCK_SELECTORS, 0));
  if (!detected) return noChallengeResult("aliyun");

  const block = detected.locator;
  if (!(await isVisible(block))) return noChallengeResult("aliyun");
  logBaxiaCaptcha("aliyun_detected", { selector: detected.selector });

  // Inside a Baxia dialog iframe the widget locators live on the frame
  // locator, but hole geometry must be read from the child frame document —
  // the top page document has no puzzle images to analyze.
  const frameContext = detected.frameContext;
  const root: BaxiaLocatorContext = frameContext?.locatorContext ?? page;
  if (frameContext && !frameContext.frame) {
    frameContext.frame = await resolveChallengeFrame(
      page,
      frameContext.iframeLocator,
    ).catch(() => null);
  }
  const evaluator: Page | Frame = frameContext?.frame ?? page;

  if (typeof page.evaluate === "function") {
    await page
      .evaluate(() => {
        try {
          if (document.exitPointerLock) document.exitPointerLock();
          window.focus();
        } catch {}
      })
      .catch(() => {});
  }

  let lastReason = "unknown";
  let attemptsRun = 0;
  let interactionsRun = 0;
  let aborted = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof page.isClosed === "function" && page.isClosed()) {
      lastReason = "page_closed";
      aborted = true;
      break;
    }
    attemptsRun = attempt;
    if (!hasInteractionMargin(options.deadlineMs, settleMs, DRAG_MARGIN_MS)) {
      lastReason = "deadline_exceeded";
      aborted = true;
      break;
    }
    const sliderTimeout = Math.max(
      100,
      clampToDeadline(sliderTimeoutMs, options.deadlineMs),
    );
    try {
      let offset = await computeAliyunPuzzleOffset(evaluator);
      if (
        !offset.ok ||
        typeof offset.offsetX !== "number" ||
        typeof offset.naturalWidth !== "number" ||
        offset.naturalWidth <= 0
      ) {
        lastReason = offset.reason || "offset_unavailable";
        logBaxiaCaptcha("aliyun_offset_failed", {
          attempt,
          reason: lastReason,
        });
      } else {
        const slider = root.locator(ALIYUN_PUZZLE_SLIDER_SELECTOR).first();
        const track = root.locator(ALIYUN_PUZZLE_TRACK_SELECTOR).first();
        await slider.waitFor({ state: "visible", timeout: sliderTimeout });
        const [sliderBox, trackBox] = await Promise.all([
          slider.boundingBox({ timeout: sliderTimeout }),
          track.boundingBox({ timeout: sliderTimeout }),
        ]);
        if (!sliderBox || !trackBox || trackBox.width <= 0) {
          lastReason = "bounds_unavailable";
          logBaxiaCaptcha("aliyun_offset_failed", {
            attempt,
            reason: lastReason,
          });
        } else {
          // offset=0 usually means the previous failed puzzle is still on
          // screen with the piece on the hole (watcher re-entry ~250ms after
          // a failed cycle). Wait for the result banner to hide (fresh
          // puzzle) and re-measure, capped: a degenerate permanent offset=0
          // (seen in HAR captures) must consume the attempt, not loop.
          let currentOffset = offset;
          let dragDistance = 0;
          let staleReads = 0;
          while (true) {
            const renderedWidth =
              typeof currentOffset.bgWidthCss === "number" &&
              currentOffset.bgWidthCss > 0
                ? currentOffset.bgWidthCss
                : trackBox.width;
            const scaleNow = renderedWidth / currentOffset.naturalWidth!;
            dragDistance = Math.round(currentOffset.offsetX! * scaleNow);
            if (dragDistance > 0 || staleReads >= 2) break;
            if (
              !hasInteractionMargin(
                options.deadlineMs,
                settleMs,
                DRAG_MARGIN_MS,
              )
            ) {
              break;
            }
            staleReads++;
            const resultLoc = root.locator(PUZZLE_RESULT_SELECTOR).first();
            if (await isVisible(resultLoc)) {
              await waitForHidden(
                resultLoc,
                clampToDeadline(
                  Math.max(retryDelayMs, 2_000),
                  options.deadlineMs,
                ),
              );
            } else {
              await sleep(clampToDeadline(retryDelayMs, options.deadlineMs));
            }
            const refreshed = await computeAliyunPuzzleOffset(evaluator);
            if (
              !refreshed.ok ||
              typeof refreshed.offsetX !== "number" ||
              typeof refreshed.naturalWidth !== "number" ||
              refreshed.naturalWidth <= 0
            ) {
              break;
            }
            currentOffset = refreshed;
          }
          const renderedWidth =
            typeof currentOffset.bgWidthCss === "number" &&
            currentOffset.bgWidthCss > 0
              ? currentOffset.bgWidthCss
              : trackBox.width;
          const scale = renderedWidth / currentOffset.naturalWidth!;
          logBaxiaCaptcha("aliyun_geometry", {
            attempt,
            offset: currentOffset.offsetX!,
            scale: Number(scale.toFixed(2)),
            distance: dragDistance,
          });
          if (dragDistance <= 0) {
            lastReason = "non_positive_distance";
          } else {
            const startX = sliderBox.x + sliderBox.width / 2;
            const startY = sliderBox.y + sliderBox.height / 2;
            const initialPieceLeftCss = currentOffset.pieceLeftCss;
            const targetPieceLeftCss = currentOffset.targetPieceLeftCss;
            const maxRailEndX =
              startX +
              Math.max(
                trackBox.width - sliderBox.width,
                dragDistance,
              );

            interactionsRun++;
            await humanDrag(
              page,
              startX,
              startY,
              startX + dragDistance,
              startY,
              {
                overshoot: false,
                adjustTargetX:
                  !currentOffset.pieceHasTransition &&
                  typeof initialPieceLeftCss === "number" &&
                  typeof targetPieceLeftCss === "number"
                    ? async ({ currentX }) => {
                        const pointerMoved = currentX - startX;
                        if (pointerMoved < 10) return null;
                        const livePieceLeft = await readAliyunPieceLeft(evaluator);
                        if (typeof livePieceLeft !== "number") return null;
                        const pieceMoved = livePieceLeft - initialPieceLeftCss;
                        if (pieceMoved <= 2) return null;
                        const ratio = Math.max(
                          0.4,
                          Math.min(2.5, pieceMoved / pointerMoved),
                        );
                        const remainingPiece =
                          targetPieceLeftCss - livePieceLeft;
                        const correctedX = currentX + remainingPiece / ratio;
                        return Math.max(
                          startX,
                          Math.min(maxRailEndX, Math.round(correctedX)),
                        );
                      }
                    : undefined,
              },
            );
            if (
              await waitForAliyunSolved(
                root,
                block,
                clampToDeadline(settleMs, options.deadlineMs),
                frameContext
                  ? { iframeLocator: frameContext.iframeLocator ?? null }
                  : { page },
              )
            ) {
              logBaxiaCaptcha(
                "aliyun_solve_succeeded",
                { attempt, distance: dragDistance },
                true,
              );
              return {
                outcome: "solved",
                widget: "aliyun",
                attemptsRun,
                interactionsRun,
                reason: lastReason,
              };
            }
            lastReason = "not_solved";
          }
        }
      }
    } catch (error) {
      lastReason =
        error instanceof Error ? error.name : "UnknownError";
      const detail = sanitizeCaptchaErrorDetail(error);
      logBaxiaCaptcha("aliyun_offset_failed", {
        attempt,
        error: lastReason,
        detail,
      });
      if (/has been closed|page closed|target closed/i.test(detail)) {
        aborted = true;
        break;
      }
    }

    if (attempt < maxAttempts) {
      if (typeof root.locator === "function") {
        const puzzleResult = root.locator(PUZZLE_RESULT_SELECTOR).first();
        if (await isVisible(puzzleResult)) {
          await waitForHidden(
            puzzleResult,
            clampToDeadline(Math.max(retryDelayMs, 4_000), options.deadlineMs),
          );
        }
      }
      if (retryDelayMs > 0) {
        await sleep(clampToDeadline(retryDelayMs, options.deadlineMs));
      }
    }
  }

  logBaxiaCaptcha(
    "aliyun_solve_failed",
    { attempts: attemptsRun, reason: lastReason },
    true,
  );
  return {
    outcome: aborted ? "aborted" : "failed",
    widget: "aliyun",
    attemptsRun,
    interactionsRun,
    reason: lastReason,
  };
}

// ─── Connect-order click challenge ───────────────────────────────────────────

export interface ConnectOrderAnalysis {
  ok: boolean;
  /** Cosine similarity matrix, targets (strip order) x tiles (grid order). */
  matrix?: number[][];
  targetCov?: number[];
  tileCov?: number[];
  reason?: string;
}

/**
 * Greedy global assignment of strip targets to grid tiles from a similarity
 * matrix: repeatedly take the best remaining (target, tile) pair. Targets
 * are a subset of the 9 distinct grid icons, so a one-to-one assignment is
 * the right shape even when a single row's argmax collides.
 */
export function assignConnectOrder(matrix: number[][]): number[] {
  const targets = matrix.length;
  const tiles = matrix[0]?.length ?? 0;
  const order = new Array<number>(targets).fill(-1);
  const usedTargets = new Set<number>();
  const usedTiles = new Set<number>();
  for (let step = 0; step < targets; step++) {
    let bestValue = -Infinity;
    let bestTarget = -1;
    let bestTile = -1;
    for (let t = 0; t < targets; t++) {
      if (usedTargets.has(t)) continue;
      const row = matrix[t] ?? [];
      for (let g = 0; g < tiles; g++) {
        if (usedTiles.has(g)) continue;
        const value = row[g] ?? -Infinity;
        if (value > bestValue) {
          bestValue = value;
          bestTarget = t;
          bestTile = g;
        }
      }
    }
    if (bestTarget < 0 || bestTile < 0) break;
    usedTargets.add(bestTarget);
    usedTiles.add(bestTile);
    order[bestTarget] = bestTile;
  }
  return order;
}

/**
 * Read the connect-order widget's canvases and score every strip target
 * against every grid tile. Strip icons are dark strokes on gold noise
 * (segmented by ink-column clusters, equal quarters as fallback); tile
 * icons are saturated strokes whose hues vary per icon (pink, purple,
 * faint pastels) on textured noise, so ink is detected adaptively as color
 * distance from each canvas' own median background. Each side is reduced to
 * an ink mask resized to 32x32, and the matrix holds Pearson correlations
 * between strip and tile descriptors.
 * Waits inside the page until the canvases are actually painted — the
 * widget injects canvases first and draws icons after its assets load.
 */
export async function computeConnectOrderMatrix(
  evaluator: Page | Frame,
  paintWaitMs?: number,
): Promise<ConnectOrderAnalysis> {
  const work = evaluator.evaluate(
    async (): Promise<ConnectOrderAnalysis> => {
      const question = document.getElementById("connect-question-canvas") as HTMLCanvasElement | null;
      if (!question || !question.width || !question.height) {
        return { ok: false, reason: "missing question canvas" };
      }
      const tiles: HTMLCanvasElement[] = [];
      for (let i = 0; i < 9; i++) {
        const tile = document.getElementById("connect-grid-" + i) as HTMLCanvasElement | null;
        if (!tile) return { ok: false, reason: "missing tile canvas " + i };
        tiles.push(tile);
      }
      let qctx: CanvasRenderingContext2D | null = null;
      const tileCtxs: Array<CanvasRenderingContext2D | null> = [];
      try {
        qctx = question.getContext("2d");
        for (const tile of tiles) tileCtxs.push(tile.getContext("2d"));
      } catch {
        return { ok: false, reason: "no 2d context" };
      }
      if (!qctx || tileCtxs.some((c) => !c)) {
        return { ok: false, reason: "no 2d context" };
      }
      // Wait until painted: transparent (alpha 0) canvases mean the widget's
      // icon assets have not been drawn yet.
      const paintDeadline = Date.now() + 20_000;
      let painted = false;
      let dbgStripAlpha = -1;
      let dbgTileAlphaMin = -1;
      while (Date.now() < paintDeadline) {
        let allPainted = true;
        try {
          const qd = qctx.getImageData(0, 0, question.width, question.height).data;
          let opaque = 0;
          let sampled = 0;
          for (let i = 3; i < qd.length; i += 4 * 97) {
            sampled++;
            if (qd[i] > 10) opaque++;
          }
          dbgStripAlpha = sampled ? Math.round((opaque / sampled) * 100) / 100 : -1;
          if (!sampled || opaque / sampled < 0.8) allPainted = false;
          if (allPainted) {
            let tileMin = 1;
            for (const tile of tiles) {
              const td = tile.getContext("2d")!.getImageData(0, 0, tile.width, tile.height).data;
              let topaque = 0;
              let tsampled = 0;
              for (let i = 3; i < td.length; i += 4 * 131) {
                tsampled++;
                if (td[i] > 10) topaque++;
              }
              const frac = tsampled ? topaque / tsampled : 0;
              if (frac < tileMin) tileMin = frac;
              if (!tsampled || frac < 0.8) {
                allPainted = false;
                break;
              }
            }
            dbgTileAlphaMin = Math.round(tileMin * 100) / 100;
          }
          if (allPainted) {
            // Backgrounds can paint a beat before the strip icons; require
            // sampled dark ink on the strip before trusting descriptors.
            // (Tile ink is hue-variable per icon, so no fixed-hue gate here —
            // descriptors use per-canvas adaptive ink below.)
            let stripInk = 0;
            for (let i = 0; i < qd.length; i += 4 * 53) {
              const lum = 0.299 * qd[i] + 0.587 * qd[i + 1] + 0.114 * qd[i + 2];
              if (qd[i + 3] > 10 && lum < 140) stripInk++;
            }
            if (stripInk < 2) allPainted = false;
          }
        } catch {
          return { ok: false, reason: "canvas tainted" };
        }
        if (allPainted) {
          painted = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      if (!painted) {
        return {
          ok: false,
          reason: `widget not painted stripAlpha=${dbgStripAlpha} tileAlphaMin=${dbgTileAlphaMin}`,
        };
      }

      const qdata = qctx.getImageData(0, 0, question.width, question.height).data;
      // Segment the strip by dark-ink column clusters (4px buckets).
      const bucketW = 4;
      const bucketCount = Math.ceil(question.width / bucketW);
      const profile: number[] = [];
      for (let b = 0; b < bucketCount; b++) profile.push(0);
      for (let y = 0; y < question.height; y++) {
        for (let x = 0; x < question.width; x++) {
          const i = (y * question.width + x) * 4;
          const lum = 0.299 * qdata[i] + 0.587 * qdata[i + 1] + 0.114 * qdata[i + 2];
          if (lum < 110) profile[Math.floor(x / bucketW)]++;
        }
      }
      const runs: Array<[number, number]> = [];
      let runStart = -1;
      let lastInk = -1;
      for (let b = 0; b < bucketCount; b++) {
        if (profile[b] > 0) {
          if (runStart < 0) runStart = b;
          lastInk = b;
        } else if (runStart >= 0 && b - lastInk > 2) {
          runs.push([runStart * bucketW, Math.min(question.width, (lastInk + 1) * bucketW)]);
          runStart = -1;
          lastInk = -1;
        }
      }
      if (runStart >= 0) {
        runs.push([runStart * bucketW, Math.min(question.width, (lastInk + 1) * bucketW)]);
      }
      const segments: Array<{ x0: number; w: number }> = [];
      if (runs.length === 4) {
        for (const [rx0, rx1] of runs) {
          const x0 = Math.max(0, rx0 - 3);
          const x1 = Math.min(question.width, rx1 + 3);
          segments.push({ x0, w: x1 - x0 });
        }
      } else {
        const cellW = question.width / 4;
        for (let t = 0; t < 4; t++) {
          segments.push({ x0: Math.floor(t * cellW), w: Math.floor(cellW) });
        }
      }

      const SIZE = 32;
      const items: Array<{
        mode: number;
        data: Uint8ClampedArray;
        sw: number;
        sh: number;
        x0: number;
        y0: number;
        w: number;
        h: number;
      }> = [];
      for (const seg of segments) {
        items.push({ mode: 0, data: qdata, sw: question.width, sh: question.height, x0: seg.x0, y0: 0, w: seg.w, h: question.height });
      }
      for (let t = 0; t < tiles.length; t++) {
        const tile = tiles[t];
        const td = tileCtxs[t]!.getImageData(0, 0, tile.width, tile.height).data;
        items.push({ mode: 1, data: td, sw: tile.width, sh: tile.height, x0: 0, y0: 0, w: tile.width, h: tile.height });
      }
      const descs: number[][] = [];
      const covs: number[] = [];
      for (const item of items) {
        const mask = document.createElement("canvas");
        mask.width = item.w;
        mask.height = item.h;
        const mctx = mask.getContext("2d");
        if (!mctx) return { ok: false, reason: "no mask context" };
        const img = mctx.createImageData(item.w, item.h);
        // Smooth 2x down/up first: both backgrounds are heavy per-pixel
        // grain, while icon strokes are coherent — averaging kills grain
        // variance and keeps strokes, which hard thresholds cannot separate.
        const smoothSrc = document.createElement("canvas");
        smoothSrc.width = item.w;
        smoothSrc.height = item.h;
        const ssctx = smoothSrc.getContext("2d");
        if (!ssctx) return { ok: false, reason: "no smooth context" };
        const sImg = ssctx.createImageData(item.w, item.h);
        for (let y = 0; y < item.h; y++) {
          for (let x = 0; x < item.w; x++) {
            const si = ((item.y0 + y) * item.sw + item.x0 + x) * 4;
            const di = (y * item.w + x) * 4;
            sImg.data[di] = item.data[si];
            sImg.data[di + 1] = item.data[si + 1];
            sImg.data[di + 2] = item.data[si + 2];
            sImg.data[di + 3] = item.data[si + 3];
          }
        }
        ssctx.putImageData(sImg, 0, 0);
        const half = document.createElement("canvas");
        half.width = Math.max(1, Math.round(item.w / 2));
        half.height = Math.max(1, Math.round(item.h / 2));
        const hctx = half.getContext("2d");
        if (!hctx) return { ok: false, reason: "no smooth context" };
        hctx.drawImage(smoothSrc, 0, 0, half.width, half.height);
        const smoothBack = document.createElement("canvas");
        smoothBack.width = item.w;
        smoothBack.height = item.h;
        const bctx = smoothBack.getContext("2d");
        if (!bctx) return { ok: false, reason: "no smooth context" };
        bctx.drawImage(half, 0, 0, item.w, item.h);
        const sdata = bctx.getImageData(0, 0, item.w, item.h).data;
        // Adaptive ink: distance from this canvas' own median color. Icon
        // hues vary per tile (pink, purple, faint pastels) and strip colors
        // vary per challenge (gold, green), so no fixed hue/luminance rule
        // survives contact with all variants; the median is the textured
        // background either way, and strokes deviate from it strongly.
        const histR: number[] = [];
        const histG: number[] = [];
        const histB: number[] = [];
        const histL: number[] = [];
        for (let b = 0; b < 256; b++) {
          histR.push(0);
          histG.push(0);
          histB.push(0);
          histL.push(0);
        }
        let sampleCount = 0;
        for (let y = 0; y < item.h; y += 3) {
          for (let x = 0; x < item.w; x += 3) {
            const si = (y * item.w + x) * 4;
            if (sdata[si + 3] <= 10) continue;
            histR[sdata[si]]++;
            histG[sdata[si + 1]]++;
            histB[sdata[si + 2]]++;
            histL[Math.round(0.299 * sdata[si] + 0.587 * sdata[si + 1] + 0.114 * sdata[si + 2])]++;
            sampleCount++;
          }
        }
        let medR = 0;
        let medG = 0;
        let medB = 0;
        let medLum = 0;
        if (sampleCount > 0) {
          const half = sampleCount / 2;
          let accR = 0;
          let accG = 0;
          let accB = 0;
          let accL = 0;
          let foundR = false;
          let foundG = false;
          let foundB = false;
          let foundL = false;
          for (let v = 0; v < 256; v++) {
            if (!foundR) {
              accR += histR[v];
              if (accR >= half) {
                medR = v;
                foundR = true;
              }
            }
            if (!foundG) {
              accG += histG[v];
              if (accG >= half) {
                medG = v;
                foundG = true;
              }
            }
            if (!foundB) {
              accB += histB[v];
              if (accB >= half) {
                medB = v;
                foundB = true;
              }
            }
            if (!foundL) {
              accL += histL[v];
              if (accL >= half) {
                medLum = v;
                foundL = true;
              }
            }
          }
        }
        let ink = 0;
        let minX = item.w;
        let minY = item.h;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < item.h; y++) {
          for (let x = 0; x < item.w; x++) {
            const si = (y * item.w + x) * 4;
            let frac = 0;
            let hard = false;
            if (sdata[si + 3] > 10) {
              if (item.mode === 0) {
                const lum = 0.299 * sdata[si] + 0.587 * sdata[si + 1] + 0.114 * sdata[si + 2];
                frac = Math.min(1, Math.max(0, (medLum - lum) / 55));
                hard = lum < medLum - 35;
              } else {
                const dr = sdata[si] - medR;
                const dg = sdata[si + 1] - medG;
                const db = sdata[si + 2] - medB;
                const dist = Math.sqrt(dr * dr + dg * dg + db * db);
                frac = Math.min(1, dist / 55);
                hard = dist > 25;
              }
            }
            if (hard) {
              ink++;
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
            const v = Math.round(frac * 255);
            const di = (y * item.w + x) * 4;
            img.data[di] = v;
            img.data[di + 1] = v;
            img.data[di + 2] = v;
            img.data[di + 3] = 255;
          }
        }
        mctx.putImageData(img, 0, 0);
        // Crop to the hard-ink bounding box tracked above before resizing:
        // strip segments are tight crops while tiles are full canvases, so
        // without this normalization the same icon lands at different
        // scale/offset and similarity collapses even for correct matches.
        const small = document.createElement("canvas");
        small.width = SIZE;
        small.height = SIZE;
        const sctx = small.getContext("2d");
        if (!sctx) return { ok: false, reason: "no small context" };
        sctx.fillStyle = "#000";
        sctx.fillRect(0, 0, SIZE, SIZE);
        if (maxX >= 0) {
          const padX = Math.max(2, Math.round((maxX - minX + 1) * 0.12));
          const padY = Math.max(2, Math.round((maxY - minY + 1) * 0.12));
          const cx0 = Math.max(0, minX - padX);
          const cy0 = Math.max(0, minY - padY);
          const cx1 = Math.min(item.w - 1, maxX + padX);
          const cy1 = Math.min(item.h - 1, maxY + padY);
          sctx.drawImage(mask, cx0, cy0, cx1 - cx0 + 1, cy1 - cy0 + 1, 0, 0, SIZE, SIZE);
        }
        const sd = sctx.getImageData(0, 0, SIZE, SIZE).data;
        const desc: number[] = [];
        for (let i = 0; i < SIZE * SIZE; i++) desc.push(sd[i * 4] / 255);
        descs.push(desc);
        covs.push(Math.round((ink / (item.w * item.h)) * 1000) / 10);
      }
      // Pearson correlation (mean-subtracted): continuous ink values carry a
      // roughly uniform noise floor from the grainy backgrounds, which
      // cosine similarity would count as shared signal; Pearson cancels it.
      const means: number[] = [];
      for (const desc of descs) {
        let sum = 0;
        for (let i = 0; i < SIZE * SIZE; i++) sum += desc[i];
        means.push(sum / (SIZE * SIZE));
      }
      const matrix: number[][] = [];
      for (let t = 0; t < 4; t++) {
        const rowArr: number[] = [];
        for (let g = 0; g < 9; g++) {
          const a = descs[t];
          const b = descs[4 + g];
          const ma = means[t];
          const mb = means[4 + g];
          let covAB = 0;
          let varA = 0;
          let varB = 0;
          for (let i = 0; i < SIZE * SIZE; i++) {
            const da = a[i] - ma;
            const db = b[i] - mb;
            covAB += da * db;
            varA += da * da;
            varB += db * db;
          }
          const denom = Math.sqrt(varA) * Math.sqrt(varB);
          rowArr.push(denom > 0 ? Math.round((covAB / denom) * 10000) / 10000 : 0);
        }
        matrix.push(rowArr);
      }
      return {
        ok: true,
        matrix,
        targetCov: covs.slice(0, 4),
        tileCov: covs.slice(4),
      };
    },
  );
  // The in-page wait above polls on its own 20s paintDeadline; when a caller
  // deadline is tighter, stop waiting Node-side at the clamped budget.
  if (paintWaitMs === undefined) return work;
  const budget = Math.max(250, Math.min(20_000, paintWaitMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ConnectOrderAnalysis>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, reason: "paint deadline" }),
      budget,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    void work.catch(() => {});
  }
}

async function waitForConnectSolved(
  root: BaxiaLocatorContext,
  container: Locator,
  timeoutMs: number,
  options: { page?: Page | null; iframeLocator?: Locator | null } = {},
): Promise<boolean> {
  const resultLocator = root.locator(CONNECT_RESULT_SELECTOR).first();
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    if (!(await isVisible(container))) return true;
    if (options.iframeLocator && !(await isVisible(options.iframeLocator))) {
      return true;
    }
    try {
      const topPage = options.page;
      if (topPage && typeof topPage.url === "function") {
        const u = topPage.url();
        if (u && !u.includes("_____tmd_____") && !u.includes("punish")) {
          return true;
        }
      }
    } catch {}
    if (await isVisible(resultLocator)) {
      const classAttr =
        typeof resultLocator.getAttribute === "function"
          ? (await resultLocator.getAttribute("class").catch(() => "")) ?? ""
          : "";
      const text =
        typeof resultLocator.textContent === "function"
          ? (await resultLocator.textContent().catch(() => "")) ?? ""
          : "";
      if (/\b(?:fail|error)\b/i.test(classAttr) || isFailureResultText(text)) {
        return false;
      }
      if (/\b(?:success|ok|verified)\b/i.test(classAttr) || isSuccessResultText(text)) {
        return true;
      }
    }
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(120, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Solve the connect-order click challenge: match each strip icon to its
 * grid tile by ink-mask similarity, then click the tiles in strip order
 * with physical mouse events. Runs unlocked internally (callers already
 * hold the captcha mouse lock on the Baxia path).
 */
async function solveConnectOrderUnlocked(
  page: Page,
  options: BaxiaSolverOptions = {},
  preDetected?: {
    selector: string;
    locator: Locator;
    frameContext?: AliyunFrameContext;
  } | null,
): Promise<DetailedCaptchaSolveResult> {
  const maxAttempts = Math.max(
    1,
    Math.min(5, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
  );
  const settleMs = Math.max(0, options.settleMs ?? DEFAULT_SETTLE_MS);
  const sliderTimeoutMs = Math.max(
    500,
    options.sliderTimeoutMs ?? DEFAULT_SLIDER_TIMEOUT_MS,
  );

  const frameContext = preDetected?.frameContext;
  const root: BaxiaLocatorContext = frameContext?.locatorContext ?? page;
  const detected: {
    selector: string;
    locator: Locator;
    frameContext?: AliyunFrameContext;
  } | null =
    preDetected ??
    (await findVisibleLocatorInRoot(root, CONNECT_CAPTCHA_SELECTORS));
  if (!detected) return noChallengeResult("connect");
  const container = detected.locator;
  if (!(await isVisible(container))) return noChallengeResult("connect");
  logBaxiaCaptcha("connect_detected", { selector: detected.selector });

  if (frameContext && !frameContext.frame) {
    frameContext.frame = await resolveChallengeFrame(
      page,
      frameContext.iframeLocator,
    ).catch(() => null);
  }
  const evaluator: Page | Frame = frameContext?.frame ?? page;

  if (typeof page.evaluate === "function") {
    await page
      .evaluate(() => {
        try {
          if (document.exitPointerLock) document.exitPointerLock();
          window.focus();
        } catch {}
      })
      .catch(() => {});
  }

  let lastReason = "unknown";
  let attemptsRun = 0;
  let interactionsRun = 0;
  let aborted = false;
  const connectSettleMs = Math.max(settleMs, 3_000);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof page.isClosed === "function" && page.isClosed()) {
      lastReason = "page_closed";
      aborted = true;
      break;
    }
    attemptsRun = attempt;
    if (!hasInteractionMargin(options.deadlineMs, connectSettleMs, 3_000)) {
      lastReason = "deadline_exceeded";
      aborted = true;
      break;
    }
    try {
      const analysis = await computeConnectOrderMatrix(
        evaluator,
        clampToDeadline(20_000, options.deadlineMs),
      );
      const matrix = analysis.matrix;
      if (
        !analysis.ok ||
        !matrix ||
        matrix.length !== 4 ||
        matrix.some((row) => !Array.isArray(row) || row.length !== 9)
      ) {
        lastReason = analysis.reason || "matrix_unavailable";
        logBaxiaCaptcha("connect_geometry", { attempt, reason: lastReason });
      } else {
        const order = assignConnectOrder(matrix);
        const bestScores = matrix.map((row) => {
          const sorted = [...row].sort((a, b) => b - a);
          return Number((sorted[0] ?? 0).toFixed(2));
        });
        logBaxiaCaptcha("connect_geometry", {
          attempt,
          order: order.join("-"),
          best: bestScores.join(","),
          cov: `${(analysis.targetCov ?? []).join("/")}|${(analysis.tileCov ?? []).join("/")}`,
        });
        let boundsMissing = false;
        for (const tileIndex of order) {
          const tile = root
            .locator(`${CONNECT_TILE_SELECTOR_PREFIX}${tileIndex}`)
            .first();
          const box = await tile
            .boundingBox({
              timeout: Math.max(
                100,
                clampToDeadline(sliderTimeoutMs, options.deadlineMs),
              ),
            })
            .catch(() => null);
          if (!box) {
            boundsMissing = true;
            break;
          }
          const cx = box.x + box.width / 2;
          const cy = box.y + box.height / 2;
          await page.mouse.move(cx, cy);
          await page.mouse.down();
          await sleep(60);
          await page.mouse.up();
          interactionsRun++;
          await sleep(350 + Math.random() * 350);
        }
        if (boundsMissing) {
          lastReason = "bounds_unavailable";
        } else if (
          await waitForConnectSolved(
            root,
            container,
            clampToDeadline(connectSettleMs, options.deadlineMs),
            frameContext
              ? { iframeLocator: frameContext.iframeLocator ?? null }
              : { page },
          )
        ) {
          logBaxiaCaptcha(
            "connect_solve_succeeded",
            { attempt, order: order.join("-") },
            true,
          );
          return {
            outcome: "solved",
            widget: "connect",
            attemptsRun,
            interactionsRun,
            reason: lastReason,
          };
        } else {
          lastReason = "not_solved";
        }
      }
    } catch (error) {
      lastReason = error instanceof Error ? error.name : "UnknownError";
      const detail = sanitizeCaptchaErrorDetail(error);
      logBaxiaCaptcha("connect_geometry", {
        attempt,
        error: lastReason,
        detail,
      });
      if (/has been closed|page closed|target closed/i.test(detail)) {
        aborted = true;
        break;
      }
    }

    if (attempt < maxAttempts) {
      const refresh = root.locator(CONNECT_REFRESH_SELECTOR).first();
      if (await isVisible(refresh)) {
        await refresh.click({ force: true }).catch(() => {});
      }
      if (retryDelayMs > 0) {
        await sleep(clampToDeadline(retryDelayMs, options.deadlineMs));
      }
    }
  }

  logBaxiaCaptcha(
    "connect_solve_failed",
    { attempts: attemptsRun, reason: lastReason },
    true,
  );
  return {
    outcome: aborted ? "aborted" : "failed",
    widget: "connect",
    attemptsRun,
    interactionsRun,
    reason: lastReason,
  };
}

export async function solveConnectOrderCaptchaDetailed(
  page: Page,
  options: BaxiaSolverOptions = {},
): Promise<DetailedCaptchaSolveResult> {
  const detected = await findVisibleLocator(page, CONNECT_CAPTCHA_SELECTORS);
  if (!detected) return noChallengeResult("connect");
  return withCaptchaMouseLock(() =>
    solveConnectOrderUnlocked(page, options, detected),
  );
}

export async function solveConnectOrderCaptcha(
  page: Page,
  options: BaxiaSolverOptions = {},
): Promise<boolean> {
  return (
    (await solveConnectOrderCaptchaDetailed(page, options)).outcome ===
    "solved"
  );
}

/** Aliyun's widget lives only on the auth page and renders quickly; probing it
 * for the whole Baxia budget would leave the NC dialog unsolved. */
const ALIYUN_PROBE_MAX_WAIT_MS = 2_000;

/**
 * Solve whichever first-party challenge is currently rendered. Called by the
 * login flow (Aliyun jigsaw) and the chat helpers (Baxia NC).
 */
export async function solveVisibleCaptcha(
  page: Page,
  options: BaxiaSolverOptions = {},
): Promise<boolean> {
  if (typeof page.isClosed === "function" && page.isClosed()) return false;

  const totalWaitMs = Math.max(0, options.waitForMs ?? 0);
  const deadline = Date.now() + totalWaitMs;

  while (true) {
    // Detect which challenge is present first, then run its solver ONCE.
    // Never fall through from a failed Aliyun puzzle into solveBaxiaCaptcha,
    // because #baxia-punish matches the same page and would re-run Aliyun
    // a second time (burning 6 attempts instead of 3).
    const aliyunDetected = await findVisibleLocator(
      page,
      ALIYUN_WAF_BLOCK_SELECTORS,
    );
    if (aliyunDetected) {
      return (
        await withCaptchaMouseLock(() =>
          solveAliyunWafCaptchaUnlocked(page, options, aliyunDetected),
        )
      ).outcome === "solved";
    }

    const connectDetected = await findVisibleLocator(
      page,
      CONNECT_CAPTCHA_SELECTORS,
    );
    if (connectDetected) {
      return (
        await withCaptchaMouseLock(() =>
          solveConnectOrderUnlocked(page, options, connectDetected),
        )
      ).outcome === "solved";
    }

    const baxiaDetected = await detectBaxiaChallenge(page, 0);
    if (baxiaDetected) {
      return (
        await withCaptchaMouseLock(() =>
          solveBaxiaCaptchaUnlocked(
            page,
            { ...options, waitForMs: 0 },
            baxiaDetected,
          ),
        )
      ).outcome === "solved";
    }

    if (Date.now() >= deadline) break;
    await sleep(Math.min(250, Math.max(50, deadline - Date.now())));
  }

  return false;
}

async function isVisible(locator: Locator): Promise<boolean> {
  return locator.isVisible().catch(() => false);
}

async function findVisibleLocator(
  page: Page,
  selectors: readonly string[],
): Promise<{ selector: string; locator: Locator } | null> {
  return findVisibleLocatorInRoot(page, selectors);
}

async function findVisibleIframe(
  page: Page,
): Promise<BaxiaChallengeTarget | null> {
  const iframe = await findVisibleLocator(page, BAXIA_IFRAME_SELECTORS);
  return iframe
    ? { iframeSelector: iframe.selector, locator: iframe.locator }
    : null;
}

async function findVisibleDocument(
  page: Page,
): Promise<BaxiaChallengeTarget | null> {
  const documentTarget = await findVisibleLocator(
    page,
    BAXIA_DOCUMENT_SELECTORS,
  );
  return documentTarget
    ? { iframeSelector: null, locator: documentTarget.locator }
    : null;
}

async function detectBaxiaChallenge(
  page: Page,
  timeoutMs: number,
): Promise<{
  dialogLocator: Locator;
  contentLocator: Locator;
  target: BaxiaChallengeTarget;
} | null> {
  const dialogLocator = page.locator(BAXIA_DIALOG_SELECTOR).first();
  const contentLocator = page.locator(BAXIA_CONTENT_SELECTOR).first();
  const topLevelRootLocator = page.locator("#baxia-punish").first();
  const deadline = Date.now() + timeoutMs;
  let dialogReported = false;

  while (true) {
    const dialogVisible = await isVisible(dialogLocator);
    const contentVisible = await isVisible(contentLocator);
    if ((dialogVisible || contentVisible) && !dialogReported) {
      logBaxiaCaptcha("dialog_detected");
      dialogReported = true;
    }

    const iframe = await findVisibleIframe(page);
    if (iframe) {
      logBaxiaCaptcha("iframe_found");
      return { dialogLocator, contentLocator, target: iframe };
    }

    const documentTarget = await findVisibleDocument(page);
    if (documentTarget) {
      logBaxiaCaptcha("challenge_detected", { scope: "top_level" });
      return {
        dialogLocator,
        // In this mode #baxia-punish/#nocaptcha is the challenge surface.
        contentLocator: (await isVisible(topLevelRootLocator))
          ? topLevelRootLocator
          : documentTarget.locator,
        target: documentTarget,
      };
    }

    if (Date.now() >= deadline) break;
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }

  if (dialogReported) {
    logBaxiaCaptcha("challenge_not_found", { scope: "dialog" });
  }
  return null;
}

async function hasSolvedState(
  challengeLocator: Locator,
  dialogLocator: Locator,
  contentLocator: Locator,
  frame: BaxiaLocatorContext,
): Promise<boolean> {
  const [challengeVisible, dialogVisible, contentVisible] = await Promise.all([
    isVisible(challengeLocator),
    isVisible(dialogLocator),
    isVisible(contentLocator),
  ]);

  // Baxia calls hide(true) on the outer dialog after it receives the success
  // message. Treat the challenge as solved only after its visible surfaces are
  // gone, which avoids refreshing headers while the postMessage is in flight.
  if (!challengeVisible && !dialogVisible && !contentVisible) return true;

  for (const selector of BAXIA_SUCCESS_SELECTOR.split(", ")) {
    if (await isVisible(frame.locator(selector.trim()))) return true;
  }
  return false;
}

async function waitForSolvedState(
  challengeLocator: Locator,
  dialogLocator: Locator,
  contentLocator: Locator,
  frame: BaxiaLocatorContext,
  timeoutMs: number,
): Promise<boolean> {
  if (await hasSolvedState(challengeLocator, dialogLocator, contentLocator, frame)) {
    return true;
  }
  if (timeoutMs <= 0) return false;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    if (
      await hasSolvedState(
        challengeLocator,
        dialogLocator,
        contentLocator,
        frame,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeCaptchaErrorDetail(error: unknown): string {
  const message =
    error instanceof Error ? error.message || error.name : String(error);
  return message
    .replace(/https?:\/\/[^\s"'`<>]+/gi, "<url>")
    .replace(/\/[^\s"'`<>]*_____tmd_____[^\s"'`<>]*/gi, "<challenge-path>")
    .replace(/x5secdata=[^\s"'`<>]*/gi, "x5secdata=<redacted>")
    .replace(/data:image\/[^\s"'`<>]+/gi, "<image-data>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

// Global mouse lock: the NC slider drag is a physical pointer interaction —
// two concurrent solvers on the same browser would interleave mouse events.
let captchaMouseLock: Promise<void> = Promise.resolve();

async function withCaptchaMouseLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = captchaMouseLock;
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  captchaMouseLock = gate;
  await previous;
  try {
    return await fn();
  } finally {
    resolve();
  }
}

/**
 * Solve a Baxia/TMD slider challenge already present in the account page.
 *
 * This adapter interacts only with the visible first-party NC challenge. It
 * supports both the usual iframe dialog and a challenge document rendered
 * directly in the page. It does not capture screenshots, HTML, cookies, or
 * challenge tokens.
 */
export async function solveBaxiaCaptchaDetailed(
  page: Page,
  options: BaxiaSolverOptions = {},
): Promise<DetailedCaptchaSolveResult> {
  // One physical mouse per browser: with concurrent relay streams on one page
  // two watchers could interleave drag events and break each other's slider.
  // Serialize the whole solve (upstream captcha-solver uses the same lock).
  return await withCaptchaMouseLock(() =>
    solveBaxiaCaptchaUnlocked(page, options),
  );
}

export async function solveBaxiaCaptcha(
  page: Page,
  options: BaxiaSolverOptions = {},
): Promise<boolean> {
  return (await solveBaxiaCaptchaDetailed(page, options)).outcome === "solved";
}

async function solveBaxiaCaptchaUnlocked(
  page: Page,
  options: BaxiaSolverOptions = {},
  preDetected?: {
    dialogLocator: Locator;
    contentLocator: Locator;
    target: BaxiaChallengeTarget;
  } | null,
): Promise<DetailedCaptchaSolveResult> {
  const waitForMs = Math.max(0, options.waitForMs ?? 0);
  const maxAttempts = Math.max(
    1,
    Math.min(5, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
  );
  const settleMs = Math.max(0, options.settleMs ?? DEFAULT_SETTLE_MS);
  const sliderTimeoutMs = Math.max(
    500,
    options.sliderTimeoutMs ?? DEFAULT_SLIDER_TIMEOUT_MS,
  );

  const detected =
    preDetected ?? (await detectBaxiaChallenge(page, waitForMs));
  if (!detected) return noChallengeResult("baxia");

  const scope = detected.target.iframeSelector ? "iframe" : "top_level";
  let lastGeometry: { track?: number; slider?: number; distance?: number } = {};
  let lastReason = "unknown";
  let lastStage = "detect";
  let lastDetail = "";

  logBaxiaCaptcha("solve_started", { scope });

  if (typeof page.evaluate === "function") {
    await page
      .evaluate(() => {
        try {
          if (document.exitPointerLock) document.exitPointerLock();
          window.focus();
        } catch {}
      })
      .catch(() => {});
  }

  // A frame selector is deliberately narrowed to the first matching iframe.
  // This matters when an old hidden Baxia iframe remains in the page after a
  // previous challenge. A null selector means the NC document is top-level.
  const frameSelector = detected.target.iframeSelector
    ? `${detected.target.iframeSelector} >> nth=0`
    : null;
  let sliderFoundReported = false;
  let sliderMissingReported = false;
  let attemptsRun = 0;
  let interactionsRun = 0;
  let aborted = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof page.isClosed === "function" && page.isClosed()) {
      lastReason = "page_closed";
      aborted = true;
      break;
    }
    attemptsRun = attempt;
    if (!hasInteractionMargin(options.deadlineMs, settleMs, DRAG_MARGIN_MS)) {
      lastReason = "deadline_exceeded";
      aborted = true;
      break;
    }
    const attemptSliderTimeout = Math.max(
      100,
      clampToDeadline(sliderTimeoutMs, options.deadlineMs),
    );
    let stage = "slider_wait";
    try {
      const frame: BaxiaLocatorContext = frameSelector
        ? page.frameLocator(frameSelector)
        : page;

      // Check if Alibaba NoCaptcha entered the error300 / errloading state
      // (e.g. from an earlier rejected drag, network hiccup, or error:i3ijM7).
      // Alibaba sometimes uses literal backticks in `id="`nc_1_refresh1`"` with no
      // inner `<a>`, so click `.errloading` directly and reload top-level punish
      // if the error banner persists.
      const reloadLink = frame.locator(BAXIA_RELOAD_SELECTOR).first();
      if (await isVisible(reloadLink)) {
        logBaxiaCaptcha("challenge_reload", { attempt });
        await reloadLink.click({ force: true }).catch(() => {});
        await sleep(500);
        if (
          !frameSelector &&
          (await isVisible(reloadLink)) &&
          typeof (page as { reload?: unknown }).reload === "function"
        ) {
          await page
            .reload({
              waitUntil: "domcontentloaded",
              timeout: attemptSliderTimeout,
            })
            .catch(() => {});
          await sleep(500);
        }
      }

      let slider: Locator;
      if (frameSelector) {
        // Baxia inside an iframe. The dialog iframe does not always serve the
        // NC slider: AWSC can render its jigsaw widget (puzzle-captcha-*)
        // inside the same punish document. Waiting only on the NC selector
        // then times out every attempt while a solvable puzzle sits in the
        // frame, so poll for either widget and delegate the jigsaw shape to
        // the Aliyun solver with a frame context (unlocked: this call already
        // holds the captcha mouse lock).
        slider = frame.locator(BAXIA_SLIDER_SELECTOR);
        if (!sliderFoundReported) {
          const found = await waitForIframeSliderOrPuzzle(
            frame,
            slider,
            attemptSliderTimeout,
          );
          if (found.kind === "puzzle") {
            const childFrame = await resolveChallengeFrame(
              page,
              detected.target.locator,
            ).catch(() => null);
            return await solveAliyunWafCaptchaUnlocked(page, options, {
              selector: found.detected.selector,
              locator: found.detected.locator,
              frameContext: {
                locatorContext: frame,
                frame: childFrame,
                iframeLocator: detected.target.locator,
              },
            });
          }
          if (found.kind === "connect") {
            const childFrame = await resolveChallengeFrame(
              page,
              detected.target.locator,
            ).catch(() => null);
            return await solveConnectOrderUnlocked(page, options, {
              selector: found.detected.selector,
              locator: found.detected.locator,
              frameContext: {
                locatorContext: frame,
                frame: childFrame,
                iframeLocator: detected.target.locator,
              },
            });
          }
          logBaxiaCaptcha("slider_found");
          sliderFoundReported = true;
        }
      } else {
        // Top-level document: could be Baxia slider, Aliyun puzzle slider, or
        // the connect-order click grid (no slider exists in that variant, so
        // check it before the unified slider wait burns the whole timeout).
        const connectDetected = await findVisibleLocator(
          page,
          CONNECT_CAPTCHA_SELECTORS,
        );
        if (connectDetected) {
          return await solveConnectOrderUnlocked(page, options, connectDetected);
        }

        const aliyunSlider = page.locator(ALIYUN_PUZZLE_SLIDER_SELECTOR).first();
        const baxiaSlider = page.locator(BAXIA_SLIDER_SELECTOR).first();
        const unified = page
          .locator(`${BAXIA_SLIDER_SELECTOR}, ${ALIYUN_PUZZLE_SLIDER_SELECTOR}`)
          .first();

        if (!sliderFoundReported) {
          await unified.waitFor({
            state: "visible",
            timeout: attemptSliderTimeout,
          });
        }

        if (await isVisible(aliyunSlider)) {
          // IMPORTANT: solveBaxiaCaptcha already holds captchaMouseLock; call the
          // unlocked helper here so delegating to Aliyun never self-deadlocks.
          return await solveAliyunWafCaptchaUnlocked(page, options);
        }

        slider = baxiaSlider;
        if (!sliderFoundReported) {
          logBaxiaCaptcha("slider_found");
          sliderFoundReported = true;
        }
      }

      stage = "geometry";
      const sliderBox = await slider.boundingBox({
        timeout: attemptSliderTimeout,
      });
      if (!sliderBox) {
        lastReason = "bounds_unavailable";
        logBaxiaCaptcha("attempt_bounds_unavailable", { attempt });
      } else {
        const track = frame.locator(BAXIA_TRACK_SELECTOR);
        const trackBox = await track.boundingBox({
          timeout: attemptSliderTimeout,
        });
        const trackWidth = trackBox?.width ?? 300;
        const dragDistance = Math.max(0, trackWidth - sliderBox.width);
        lastGeometry = {
          track: Math.round(trackWidth),
          slider: Math.round(sliderBox.width),
          distance: Math.round(dragDistance),
        };
        logBaxiaCaptcha("attempt_geometry", {
          attempt,
          ...lastGeometry,
        });

        if (dragDistance > 0) {
          stage = "drag";
          interactionsRun++;
          await humanDrag(
            page,
            sliderBox.x + sliderBox.width / 2,
            sliderBox.y + sliderBox.height / 2,
            sliderBox.x + sliderBox.width / 2 + dragDistance,
            sliderBox.y + sliderBox.height / 2,
            { overshoot: false },
          );
        }
      }

      stage = "settle";
      if (
        await waitForSolvedState(
          detected.target.locator,
          detected.dialogLocator,
          detected.contentLocator,
          frame,
          clampToDeadline(settleMs, options.deadlineMs),
        )
      ) {
        logBaxiaCaptcha(
          "solve_succeeded",
          {
            scope,
            attempt,
            ...lastGeometry,
          },
          true,
        );
        return {
          outcome: "solved",
          widget: "baxia",
          attemptsRun,
          interactionsRun,
          reason: lastReason,
        };
      }

      lastReason = "not_solved";
      logBaxiaCaptcha("attempt_not_solved", { attempt });
    } catch (error) {
      const errorKind = error instanceof Error ? error.name : "UnknownError";
      const detail = sanitizeCaptchaErrorDetail(error);
      if (!sliderFoundReported && !sliderMissingReported) {
        lastReason = "slider_not_found";
        logBaxiaCaptcha("slider_not_found", { attempt, stage, detail });
        sliderMissingReported = true;
      } else {
        lastReason = errorKind;
      }
      lastStage = stage;
      lastDetail = detail;
      // Include only a sanitized detail: full Playwright errors can contain
      // challenge URLs or page data that should not reach application logs.
      logBaxiaCaptcha("attempt_failed", {
        attempt,
        stage,
        error: errorKind,
        detail,
      });
      if (/has been closed|page closed|target closed/i.test(detail)) {
        aborted = true;
        break;
      }
    }

    if (attempt < maxAttempts && retryDelayMs > 0) {
      await sleep(clampToDeadline(retryDelayMs, options.deadlineMs));
    }
  }

  if (!sliderFoundReported && !sliderMissingReported) {
    lastReason = "slider_not_found";
    logBaxiaCaptcha("slider_not_found");
  }
  logBaxiaCaptcha(
    "solve_failed",
    {
      scope,
      attempts: attemptsRun,
      reason: lastReason,
      stage: lastStage,
      detail: lastDetail || lastReason,
    },
    true,
  );
  return {
    outcome: aborted ? "aborted" : "failed",
    widget: "baxia",
    attemptsRun,
    interactionsRun,
    reason: lastReason,
  };
}

export type BaxiaCaptchaWatcherStatus =
  | "solved"
  | "exhausted"
  | "stopped"
  | "timeout"
  | "closed";

export interface BaxiaCaptchaWatcherResult {
  status: BaxiaCaptchaWatcherStatus;
  /** Detected-failure cycles with real interactions (budget counter). */
  cycles: number;
  attempts: number;
  interactions: number;
  lastReason?: string;
}

export interface BaxiaCaptchaWatcher {
  stop(): void;
  promise: Promise<boolean>;
  result: Promise<BaxiaCaptchaWatcherResult>;
}

const WATCHER_MAX_NOT_READY_CYCLES = 3;

/**
 * Watch for a challenge that appears while a browser fetch is still waiting
 * for response metadata. The watcher intentionally does not hold the account
 * page mutex: the browser-side fetch already returned from page.evaluate and
 * the page must remain interactive while the challenge is displayed.
 *
 * Failure budget: cycles that detected a challenge and interacted count
 * toward maxCycles (default 2); no_challenge polls never count, and cycles
 * that never got to interact (widget not ready) have their own small cap.
 * Exhaustion is reported via `result` so callers can rotate the account
 * immediately instead of waiting out the whole metadata deadline.
 */
export function startBaxiaCaptchaWatcher(
  page: Page,
  timeoutMs: number,
  options: Omit<BaxiaSolverOptions, "waitForMs"> = {},
): BaxiaCaptchaWatcher {
  let stopped = false;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const maxCycles = Math.max(
    1,
    Math.min(5, Math.floor(options.maxCycles ?? 2) || 2),
  );
  const isClosed = (): boolean =>
    typeof page.isClosed === "function" && page.isClosed();

  const result = (async (): Promise<BaxiaCaptchaWatcherResult> => {
    let failedCycles = 0;
    let notReadyCycles = 0;
    let attempts = 0;
    let interactions = 0;
    let lastReason: string | undefined;
    let status: BaxiaCaptchaWatcherStatus | undefined;

    while (!stopped && Date.now() < deadline) {
      let cycleSpacingMs = 250;
      try {
        if (isClosed()) {
          status = "closed";
          break;
        }
        const detailed = await solveBaxiaCaptchaDetailed(page, {
          ...options,
          waitForMs: 0,
          deadlineMs: deadline,
        });
        attempts += detailed.attemptsRun;
        interactions += detailed.interactionsRun;
        if (detailed.reason) lastReason = detailed.reason;
        if (detailed.outcome === "solved") {
          status = "solved";
          break;
        }
        if (detailed.outcome === "aborted") {
          status = isClosed() ? "closed" : "timeout";
          break;
        }
        if (detailed.outcome === "failed") {
          if (detailed.interactionsRun > 0) {
            failedCycles++;
            notReadyCycles = 0;
          } else {
            notReadyCycles++;
          }
          if (
            failedCycles >= maxCycles ||
            notReadyCycles >= WATCHER_MAX_NOT_READY_CYCLES
          ) {
            status = "exhausted";
            logBaxiaCaptcha(
              "watcher_exhausted",
              {
                cycles: failedCycles,
                attempts,
                interactions,
                reason: lastReason ?? "unknown",
              },
              true,
            );
            break;
          }
          cycleSpacingMs = Math.max(
            250,
            options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
          );
        }
      } catch {
        // A page reset/close is handled by the owning browser request.
        if (isClosed()) {
          status = "closed";
          break;
        }
      }

      if (!stopped && Date.now() < deadline) {
        await sleep(Math.min(cycleSpacingMs, Math.max(1, deadline - Date.now())));
      }
    }

    status ??= stopped ? "stopped" : "timeout";
    return { status, cycles: failedCycles, attempts, interactions, lastReason };
  })();

  return {
    stop: () => {
      stopped = true;
    },
    promise: result.then((r) => r.status === "solved"),
    result,
  };
}
