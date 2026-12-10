import type { Frame, Locator, Page } from "patchright";
import { humanDrag, sleep } from "./human-behavior.ts";


export const BAXIA_DIALOG_SELECTOR = ".baxia-dialog";
export const BAXIA_CONTENT_SELECTOR = "#baxia-dialog-content";

const CAPTCHA_EVENT_EMOJI: Record<string, string> = {
  dialog_detected: "🛡️",
  challenge_opened: "🚪",
  challenge_reload: "🔄",
  recovery_skipped: "⏭️",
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
 * Wait for whichever widget the dialog iframe actually serves: the NC slider
 * or the AWSC jigsaw. The inject happens after the iframe appears (the
 * punish document starts with an empty captcha container), so visibility is
 * re-checked between short NC waits instead of burning the whole timeout on
 * a slider selector that may never exist in this widget variant.
 */
async function waitForIframeSliderOrPuzzle(
  frame: BaxiaLocatorContext,
  slider: Locator,
  timeoutMs: number,
): Promise<
  | { kind: "baxia" }
  | { kind: "puzzle"; detected: { selector: string; locator: Locator } }
> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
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
}

/**
 * Solve the Aliyun WAF jigsaw challenge rendered on the sign-in page. The
 * widget is not inside an iframe and its puzzle geometry comes from the two
 * server-supplied images, so the solver locates the hole by image analysis
 * before driving the slider with the same human-like drag as Baxia.
 */
export async function solveAliyunWafCaptcha(
  page: Page,
  options: AliyunWafSolverOptions = {},
): Promise<boolean> {
  const waitForMs = Math.max(0, options.waitForMs ?? 0);
  const detected = await findVisibleLocatorWithin(
    page,
    ALIYUN_WAF_BLOCK_SELECTORS,
    waitForMs,
  );
  if (!detected) return false;

  // The same physical-pointer rule as Baxia: two solvers must never
  // interleave drag events on one browser.
  return withCaptchaMouseLock(() =>
    solveAliyunWafCaptchaUnlocked(page, options, detected),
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
): Promise<boolean> {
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
  if (!detected) return false;

  const block = detected.locator;
  if (!(await isVisible(block))) return false;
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
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof page.isClosed === "function" && page.isClosed()) {
      lastReason = "page_closed";
      break;
    }
    try {
      const offset = await computeAliyunPuzzleOffset(evaluator);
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
        await slider.waitFor({ state: "visible", timeout: sliderTimeoutMs });
        const [sliderBox, trackBox] = await Promise.all([
          slider.boundingBox({ timeout: sliderTimeoutMs }),
          track.boundingBox({ timeout: sliderTimeoutMs }),
        ]);
        if (!sliderBox || !trackBox || trackBox.width <= 0) {
          lastReason = "bounds_unavailable";
          logBaxiaCaptcha("aliyun_offset_failed", {
            attempt,
            reason: lastReason,
          });
        } else {
          const renderedWidth =
            typeof offset.bgWidthCss === "number" && offset.bgWidthCss > 0
              ? offset.bgWidthCss
              : trackBox.width;
          const scale = renderedWidth / offset.naturalWidth;
          const dragDistance = Math.round(offset.offsetX * scale);
          logBaxiaCaptcha("aliyun_geometry", {
            attempt,
            offset: offset.offsetX,
            scale: Number(scale.toFixed(2)),
            distance: dragDistance,
          });
          if (dragDistance <= 0) {
            lastReason = "non_positive_distance";
          } else {
            const startX = sliderBox.x + sliderBox.width / 2;
            const startY = sliderBox.y + sliderBox.height / 2;
            const initialPieceLeftCss = offset.pieceLeftCss;
            const targetPieceLeftCss = offset.targetPieceLeftCss;
            const maxRailEndX =
              startX +
              Math.max(
                trackBox.width - sliderBox.width,
                dragDistance,
              );

            await humanDrag(
              page,
              startX,
              startY,
              startX + dragDistance,
              startY,
              {
                overshoot: false,
                adjustTargetX:
                  !offset.pieceHasTransition &&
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
                settleMs,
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
              return true;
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
        break;
      }
    }

    if (attempt < maxAttempts) {
      if (typeof root.locator === "function") {
        const puzzleResult = root.locator(PUZZLE_RESULT_SELECTOR).first();
        if (await isVisible(puzzleResult)) {
          await waitForHidden(puzzleResult, Math.max(retryDelayMs, 4_000));
        }
      }
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }
  }

  logBaxiaCaptcha(
    "aliyun_solve_failed",
    { attempts: maxAttempts, reason: lastReason },
    true,
  );
  return false;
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
      return await withCaptchaMouseLock(() =>
        solveAliyunWafCaptchaUnlocked(page, options, aliyunDetected),
      );
    }

    const baxiaDetected = await detectBaxiaChallenge(page, 0);
    if (baxiaDetected) {
      return await withCaptchaMouseLock(() =>
        solveBaxiaCaptchaUnlocked(
          page,
          { ...options, waitForMs: 0 },
          baxiaDetected,
        ),
      );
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
export async function solveBaxiaCaptcha(
  page: Page,
  options: BaxiaSolverOptions = {},
): Promise<boolean> {
  // One physical mouse per browser: with concurrent relay streams on one page
  // two watchers could interleave drag events and break each other's slider.
  // Serialize the whole solve (upstream captcha-solver uses the same lock).
  return await withCaptchaMouseLock(() => solveBaxiaCaptchaUnlocked(page, options));
}

async function solveBaxiaCaptchaUnlocked(
  page: Page,
  options: BaxiaSolverOptions = {},
  preDetected?: {
    dialogLocator: Locator;
    contentLocator: Locator;
    target: BaxiaChallengeTarget;
  } | null,
): Promise<boolean> {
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
  if (!detected) return false;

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

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof page.isClosed === "function" && page.isClosed()) {
      lastReason = "page_closed";
      break;
    }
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
            .reload({ waitUntil: "domcontentloaded", timeout: sliderTimeoutMs })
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
            sliderTimeoutMs,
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
          logBaxiaCaptcha("slider_found");
          sliderFoundReported = true;
        }
      } else {
        // Top-level document: could be Baxia slider or Aliyun puzzle slider
        const aliyunSlider = page.locator(ALIYUN_PUZZLE_SLIDER_SELECTOR).first();
        const baxiaSlider = page.locator(BAXIA_SLIDER_SELECTOR).first();
        const unified = page
          .locator(`${BAXIA_SLIDER_SELECTOR}, ${ALIYUN_PUZZLE_SLIDER_SELECTOR}`)
          .first();

        if (!sliderFoundReported) {
          await unified.waitFor({ state: "visible", timeout: sliderTimeoutMs });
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
      const sliderBox = await slider.boundingBox({ timeout: sliderTimeoutMs });
      if (!sliderBox) {
        lastReason = "bounds_unavailable";
        logBaxiaCaptcha("attempt_bounds_unavailable", { attempt });
      } else {
        const track = frame.locator(BAXIA_TRACK_SELECTOR);
        const trackBox = await track.boundingBox({ timeout: sliderTimeoutMs });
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
          settleMs,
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
        return true;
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
        break;
      }
    }

    if (attempt < maxAttempts && retryDelayMs > 0) {
      await sleep(retryDelayMs);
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
      attempts: maxAttempts,
      reason: lastReason,
      stage: lastStage,
      detail: lastDetail || lastReason,
    },
    true,
  );
  return false;
}

export interface BaxiaCaptchaWatcher {
  stop(): void;
  promise: Promise<boolean>;
}

/**
 * Watch for a challenge that appears while a browser fetch is still waiting
 * for response metadata. The watcher intentionally does not hold the account
 * page mutex: the browser-side fetch already returned from page.evaluate and
 * the page must remain interactive while the challenge is displayed.
 */
export function startBaxiaCaptchaWatcher(
  page: Page,
  timeoutMs: number,
  options: Omit<BaxiaSolverOptions, "waitForMs"> = {},
): BaxiaCaptchaWatcher {
  let stopped = false;
  const deadline = Date.now() + Math.max(0, timeoutMs);

  const promise = (async (): Promise<boolean> => {
    while (!stopped && Date.now() < deadline) {
      try {
        if (page.isClosed()) break;
        const solved = await solveBaxiaCaptcha(page, {
          ...options,
          waitForMs: 0,
        });
        if (solved) return true;
      } catch {
        // A page reset/close is handled by the owning browser request.
      }

      if (!stopped && Date.now() < deadline) {
        await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
      }
    }
    return false;
  })();

  return {
    stop: () => {
      stopped = true;
    },
    promise,
  };
}
