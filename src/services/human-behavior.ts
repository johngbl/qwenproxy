import type { Page } from "patchright";

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function humanDelay(
  minMs: number,
  maxMs: number,
  rng: () => number = Math.random,
): number {
  if (maxMs <= minMs) return minMs;
  const midpoint = (minMs + maxMs) / 2;
  const jitter = (rng() - 0.5) * (maxMs - minMs);
  return Math.round(Math.max(minMs, Math.min(maxMs, midpoint + jitter)));
}

/**
 * Box-Muller gaussian sample (mean 0, sigma 1). Uniform jitter is itself a bot
 * signature: real pointer noise clusters around zero, so the Baxia slider
 * scorer treats a flat distribution as synthetic.
 */
export function gaussianNoise(rng: () => number = Math.random): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Log-normal delay: most steps are quick, a few are long — the heavy tail real
 * hands produce. Linear/uniform sleeps read as a metronome to the scorer.
 */
export function logNormalDelay(
  medianMs: number,
  sigma: number,
  rng: () => number = Math.random,
): number {
  return Math.max(1, Math.round(medianMs * Math.exp(sigma * gaussianNoise(rng))));
}

/** One pointer sample of a slider drag. */
export interface DragSample {
  x: number;
  y: number;
  /** Delay to wait BEFORE emitting this sample. */
  delayMs: number;
}

export interface DragOptions {
  /**
   * Overshoot past the target and correct backwards (natural for mid-track
   * jigsaw slots, harmful when dragging a Baxia NoCaptcha bar to a hard rail end).
   */
  overshoot?: boolean;
  /**
   * Optional mid-drag calibration hook invoked once at ~60% of the initial
   * distance while `mouse.down()` is held. Returns an updated viewport `targetX`
   * based on live DOM feedback (e.g. actual puzzle piece displacement).
   */
  adjustTargetX?: (info: {
    startX: number;
    currentX: number;
    plannedEndX: number;
  }) => Promise<number | null | undefined>;
}

/**
 * Pure trajectory generator for a human slider drag.
 *
 * Baxia scores the *shape* of the drag, not just its endpoints, so the path
 * must reproduce the things a real hand does that a linear ramp does not:
 * an acceleration ramp, optional overshoot+correction, and dwell pauses mid-path.
 */
export function buildDragTrajectory(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  rng: () => number = Math.random,
  options: DragOptions = {},
): DragSample[] {
  const distance = Math.hypot(endX - startX, endY - startY);
  const steps = Math.max(30, Math.min(50, Math.round(distance / 6)));
  const samples: DragSample[] = [];
  const allowOvershoot = options.overshoot !== false;

  // Overshoot target: real hands decelerate late and pass the mark, then
  // correct. Disabled when dragging flush to the end of a full-width rail.
  const overshootX = allowOvershoot
    ? endX + Math.max(4, distance * 0.12)
    : endX;
  const correctionSteps = allowOvershoot
    ? Math.max(4, Math.round(steps * 0.2))
    : 0;

  for (let step = 1; step <= steps; step++) {
    const progress = step / steps;
    // Cubic ease-in-out with an acceleration ramp: slow start, fast middle.
    const eased =
      progress < 0.5
        ? 4 * progress * progress * progress
        : 1 - Math.pow(-2 * progress + 2, 3) / 2;
    const ramp = 0.7 + Math.min(0.6, progress * 1.3);

    const targetX = startX + (overshootX - startX) * eased;
    const jitterY = gaussianNoise(rng) * 1.2;

    // Micro-pauses: humans hesitate at roughly a third and two thirds of a
    // deliberate drag.
    const nearPause =
      Math.abs(progress - 0.3) < 1 / steps || Math.abs(progress - 0.65) < 1 / steps;
    const delayMs = nearPause
      ? logNormalDelay(90, 0.5, rng)
      : logNormalDelay(14 / ramp, 0.45, rng);

    samples.push({
      x: targetX,
      y: startY + (endY - startY) * eased + jitterY,
      delayMs,
    });
  }

  // Correction phase: ease the pointer back from the overshoot onto the target.
  for (let step = 1; step <= correctionSteps; step++) {
    const progress = step / correctionSteps;
    const eased = 1 - Math.pow(1 - progress, 2);
    samples.push({
      x: overshootX + (endX - overshootX) * eased,
      y: endY + gaussianNoise(rng) * 0.8,
      delayMs: logNormalDelay(22, 0.4, rng),
    });
  }

  // Land exactly on the target so the slider registers the release in-range.
  samples.push({ x: endX, y: endY, delayMs: logNormalDelay(18, 0.3, rng) });
  return samples;
}

export async function humanDrag(
  page: Page,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  options: DragOptions = {},
): Promise<void> {
  // Approach with its own path, then dwell before pressing: a pointer that
  // teleports onto the handle and clicks instantly is the classic automation
  // signature.
  await page.mouse.move(startX, startY, { steps: 8 });
  await sleep(logNormalDelay(160, 0.5));
  await page.mouse.down();
  await sleep(logNormalDelay(120, 0.5));

  try {
    const samples = buildDragTrajectory(
      startX,
      startY,
      endX,
      endY,
      Math.random,
      options,
    );
    const totalDistance = Math.hypot(endX - startX, endY - startY);

    if (options.adjustTargetX && totalDistance >= 24 && samples.length >= 10) {
      const splitIndex = Math.max(4, Math.floor(samples.length * 0.6));
      let currentX = startX;
      let currentY = startY;
      for (let i = 0; i < splitIndex; i++) {
        const sample = samples[i]!;
        await sleep(sample.delayMs);
        await page.mouse.move(sample.x, sample.y, { steps: 1 });
        currentX = sample.x;
        currentY = sample.y;
      }

      const adjusted = await options
        .adjustTargetX({ startX, currentX, plannedEndX: endX })
        .catch(() => null);
      const finalEndX =
        typeof adjusted === "number" && Number.isFinite(adjusted)
          ? adjusted
          : endX;

      const remainingDistance = Math.abs(finalEndX - currentX);
      const tailSteps = Math.max(8, Math.min(24, Math.round(remainingDistance / 6)));
      for (let step = 1; step <= tailSteps; step++) {
        const progress = step / tailSteps;
        const eased = 1 - Math.pow(1 - progress, 2);
        const targetX = currentX + (finalEndX - currentX) * eased;
        const targetY =
          currentY + (endY - currentY) * eased + gaussianNoise() * 0.8;
        await sleep(logNormalDelay(16, 0.4));
        await page.mouse.move(targetX, targetY, { steps: 1 });
      }
      await sleep(logNormalDelay(18, 0.3));
      await page.mouse.move(finalEndX, endY, { steps: 1 });
    } else {
      for (const sample of samples) {
        await sleep(sample.delayMs);
        await page.mouse.move(sample.x, sample.y, { steps: 1 });
      }
    }
    // Dwell before release — humans verify the handle is in place.
    await sleep(logNormalDelay(220, 0.5));
  } finally {
    // A page closed mid-drag (watcher timeout / account switch) must not let
    // mouse.up() throw a second Target-closed error masking the real one.
    try {
      const closed =
        typeof (page as { isClosed?: unknown }).isClosed === "function"
          ? page.isClosed()
          : false;
      if (!closed) await page.mouse.up();
    } catch {}
  }
}

export async function subtlePageActivity(page: Page): Promise<void> {
  if (page.isClosed()) return;

  const viewport = page.viewportSize();
  if (!viewport) return;

  try {
    const x = Math.floor(viewport.width * (0.25 + Math.random() * 0.5));
    const y = Math.floor(viewport.height * (0.25 + Math.random() * 0.5));
    await page.mouse.move(x, y, { steps: 6 + Math.floor(Math.random() * 8) });

    if (Math.random() < 0.35) {
      await page.mouse.wheel(0, Math.random() < 0.5 ? 60 : -60).catch(() => {});
    }

    await page
      .evaluate(() => {
        try {
          const target = document.querySelector(
            '[data-testid="sidebar"], .sidebar, nav, aside, main',
          );
          if (target) {
            target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            target.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
          }
        } catch {
          // Best-effort keep-alive only.
        }
      })
      .catch(() => {});
  } catch (err: any) {
    if (page.isClosed()) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("Target page, context or browser has been closed") ||
      msg.includes("Browser has been closed") ||
      msg.includes("Target closed") ||
      msg.includes("Target crashed") ||
      msg.includes("Page crashed") ||
      msg.includes("Connection closed")
    ) {
      return;
    }
    throw err;
  }
}
