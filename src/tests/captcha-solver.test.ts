import { test } from "node:test";
import assert from "node:assert/strict";
import type { FrameLocator, Locator, Page } from "patchright";
import {
  assignConnectOrder,
  computeAliyunPuzzleOffset,
  extractBaxiaChallengeUrl,
  solveAliyunWafCaptcha,
  solveAliyunWafCaptchaDetailed,
  solveBaxiaCaptcha,
  solveBaxiaCaptchaDetailed,
  solveVisibleCaptcha,
  startBaxiaCaptchaWatcher,
} from "../services/captcha-solver.ts";
import { humanDrag } from "../services/human-behavior.ts";

type LocatorOptions = {
  isVisible?: () => Promise<boolean>;
  waitFor?: (options?: unknown) => Promise<void>;
  boundingBox?: () => Promise<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>;
  getAttribute?: (name: string) => Promise<string | null>;
  textContent?: () => Promise<string | null>;
};

function locator(options: LocatorOptions = {}): Locator {
  const value = {
    first: () => value,
    isVisible: options.isVisible ?? (async () => false),
    waitFor: options.waitFor ?? (async () => undefined),
    boundingBox: options.boundingBox ?? (async () => null),
    getAttribute: options.getAttribute ?? (async () => null),
    textContent: options.textContent ?? (async () => ""),
  };
  return value as unknown as Locator;
}

function pageWithLocators(
  locators: Record<string, Locator>,
  frame: FrameLocator,
  mouse: Page["mouse"] = {
    move: async () => undefined,
    down: async () => undefined,
    up: async () => undefined,
  } as unknown as Page["mouse"],
): Page {
  const fallback = locator();
  const resolveLocator = (selector: string): Locator =>
    locators[selector] ??
    (selector.includes("nc_1_n1z") ? locators["#nc_1_n1z"] : undefined) ??
    (selector.includes("nc_1_n1t") ? locators["#nc_1_n1t"] : undefined) ??
    ((!selector.includes(".ok") &&
      !selector.includes(".fail") &&
      (selector.includes("sliding-slider") || selector.includes("puzzle-captcha-btn")))
      ? locators["#aliyunCaptcha-sliding-slider"] ?? locators["#puzzle-captcha-btn"]
      : undefined) ??
    ((!selector.includes(".ok") &&
      !selector.includes(".fail") &&
      (selector.includes("sliding-body") || selector.includes("puzzle-captcha-slider")))
      ? locators["#aliyunCaptcha-sliding-body"] ?? locators[".puzzle-captcha-slider"]
      : undefined) ??
    fallback;
  return {
    locator: resolveLocator,
    frameLocator: () => frame,
    mouse,
  } as unknown as Page;
}

function captureWarnings(): {
  warnings: string[];
  restore: () => void;
} {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
  return {
    warnings,
    restore: () => {
      console.warn = originalWarn;
    },
  };
}

function baxiaFrame(slider: Locator, track: Locator): FrameLocator {
  return {
    locator: (selector: string) => {
      if (
        selector.includes("nc_1_n1z") ||
        selector.includes(".btn_slide")
      ) {
        return slider;
      }
      if (
        selector.includes("nc_1_n1t") ||
        selector.includes(".nc_scale")
      ) {
        return track;
      }
      return locator();
    },
  } as unknown as FrameLocator;
}

test("captcha solver returns false when no Baxia challenge is visible", async () => {
  const page = pageWithLocators({}, baxiaFrame(locator(), locator()));

  assert.equal(await solveBaxiaCaptcha(page), false);
});

test("aliyun solver returns false when no jigsaw challenge is visible", async () => {
  const page = pageWithLocators({}, baxiaFrame(locator(), locator()));

  assert.equal(await solveAliyunWafCaptcha(page), false);
  assert.equal(await solveVisibleCaptcha(page), false);
});

test("aliyun solver drags the jigsaw slider and clears the block", async () => {
  let blockVisible = true;
  let mouseUpCalls = 0;
  const block = locator({
    isVisible: () => Promise.resolve(blockVisible),
  });
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 50, y: 100, width: 40, height: 40 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 50, y: 100, width: 300, height: 40 }),
  });
  const page = pageWithLocators(
    {
      "#waf_nc_block": block,
      "#aliyunCaptcha-sliding-slider": slider,
      "#aliyunCaptcha-sliding-body": track,
    },
    baxiaFrame(locator(), locator()),
    {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => {
        mouseUpCalls++;
        blockVisible = false;
      },
    } as unknown as Page["mouse"],
  );
  (page as unknown as { evaluate: () => Promise<unknown> }).evaluate =
    async () => ({
      ok: true,
      offsetX: 150,
      naturalWidth: 300,
    });
  const captured = captureWarnings();

  try {
    const solved = await solveAliyunWafCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 100,
      waitForMs: 0,
    });

    assert.equal(solved, true);
    assert.equal(mouseUpCalls, 1);
    assert.ok(
      captured.warnings.some(
        (warning) =>
          warning.startsWith("✅ [Captcha] aliyun_solve_succeeded") &&
          warning.includes("distance=150"),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("aliyun solver handles the Sufei punish puzzle captcha with #puzzle-captcha-btn", async () => {
  let blockVisible = true;
  let mouseUpCalls = 0;
  const block = locator({
    isVisible: () => Promise.resolve(blockVisible),
  });
  const slider = locator({
    isVisible: async () => blockVisible,
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 0, y: 180, width: 48, height: 34 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 0, y: 180, width: 320, height: 24 }),
  });
  const page = pageWithLocators(
    {
      ".puzzle-captcha-container": block,
      "#puzzle-captcha-btn": slider,
      ".puzzle-captcha-slider": track,
    },
    baxiaFrame(locator(), locator()),
    {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => {
        mouseUpCalls++;
        blockVisible = false;
      },
    } as unknown as Page["mouse"],
  );
  (page as unknown as { evaluate: () => Promise<unknown> }).evaluate =
    async () => ({
      ok: true,
      offsetX: 181,
      naturalWidth: 320,
    });
  const captured = captureWarnings();

  try {
    const solved = await solveAliyunWafCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 100,
      waitForMs: 0,
    });

    assert.equal(solved, true);
    assert.equal(mouseUpCalls, 1);
    assert.ok(
      captured.warnings.some(
        (warning) =>
          warning.startsWith("✅ [Captcha] aliyun_solve_succeeded") &&
          warning.includes("distance=181"),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("captcha solver handles the current container with a nested iframe", async () => {
  let challengeVisible = true;
  let mouseDownCalls = 0;
  let mouseUpCalls = 0;
  const visible = () => Promise.resolve(challengeVisible);
  const dialog = locator({ isVisible: visible });
  const content = locator({ isVisible: visible });
  const iframe = locator({ isVisible: visible });
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 10, y: 20, width: 40, height: 40 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 40 }),
  });
  const frame = baxiaFrame(slider, track);
  const page = pageWithLocators(
    {
      ".baxia-dialog": dialog,
      "#baxia-dialog-content": content,
      ".baxia-dialog #baxia-dialog-content iframe": iframe,
    },
    frame,
    {
      move: async () => undefined,
      down: async () => {
        mouseDownCalls++;
      },
      up: async () => {
        mouseUpCalls++;
        challengeVisible = false;
      },
    } as unknown as Page["mouse"],
  );
  const captured = captureWarnings();

  try {
    const solved = await solveBaxiaCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 0,
    });

    assert.equal(solved, true);
    assert.equal(mouseDownCalls, 1);
    assert.equal(mouseUpCalls, 1);
    assert.ok(
      captured.warnings.some(
        (warning) =>
          warning.startsWith("✅ [Captcha] solve_succeeded") &&
          warning.includes("scope=\"iframe\"") &&
          warning.includes("attempt=1") &&
          warning.includes("track=300") &&
          warning.includes("slider=40") &&
          warning.includes("distance=260"),
      ),
    );
  } finally {
    captured.restore();
  }
});

function iframePuzzlePage(delayed: boolean): {
  page: Page;
  stats: { mouseUpCalls: number; ncWaitForCalls: number };
} {
  const stats = { mouseUpCalls: 0, ncWaitForCalls: 0 };
  let puzzleVisible = !delayed;
  let solved = false;
  const puzzleNow = () => puzzleVisible && !solved;
  const puzzleBlock = locator({ isVisible: async () => puzzleNow() });
  const puzzleSlider = locator({
    isVisible: async () => puzzleNow(),
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 600, y: 300, width: 48, height: 34 }),
  });
  const puzzleTrack = locator({
    isVisible: async () => puzzleNow(),
    boundingBox: async () => ({ x: 600, y: 300, width: 320, height: 24 }),
  });
  const ncSlider = locator({
    waitFor: async () => {
      stats.ncWaitForCalls++;
      if (delayed) {
        // Genuine 500ms slice timeout; the widget injects during the wait.
        await new Promise((resolve) => setTimeout(resolve, 500));
        puzzleVisible = true;
      }
      throw new Error("Timeout 500ms exceeded");
    },
    boundingBox: async () => ({ x: 600, y: 300, width: 40, height: 40 }),
  });
  const hidden = locator();
  const frame = {
    locator: (selector: string) => {
      if (
        selector.includes(".ok") ||
        selector.includes(".fail") ||
        selector.includes("puzzle-captcha-result") ||
        selector.includes("verified") ||
        selector.includes("SUCCESS")
      ) {
        return hidden;
      }
      if (selector.includes("puzzle-captcha-btn")) return puzzleSlider;
      if (selector.includes("puzzle-captcha-slider")) return puzzleTrack;
      if (selector.includes("puzzle-captcha-container")) return puzzleBlock;
      if (selector.includes("nc_1_n1z") || selector.includes(".btn_slide")) {
        return ncSlider;
      }
      if (selector.includes("nc_1_n1t") || selector.includes(".nc_scale")) {
        return puzzleTrack;
      }
      return hidden;
    },
  } as unknown as FrameLocator;
  const visible = () => Promise.resolve(!solved);
  const dialog = locator({ isVisible: visible });
  const content = locator({ isVisible: visible });
  const iframe = locator({ isVisible: visible });
  const page = pageWithLocators(
    {
      ".baxia-dialog": dialog,
      "#baxia-dialog-content": content,
      ".baxia-dialog #baxia-dialog-content iframe": iframe,
    },
    frame,
    {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => {
        stats.mouseUpCalls++;
        solved = true;
      },
    } as unknown as Page["mouse"],
  );
  const mainFrame = { url: () => "https://chat.qwen.ai/" };
  const childFrame = {
    url: () =>
      "https://chat.qwen.ai/api/v2/chat/completions/_____tmd_____/punish?x5secdata=abc",
    evaluate: async () => ({ ok: true, offsetX: 181, naturalWidth: 320 }),
  };
  const mutablePage = page as unknown as Record<string, unknown>;
  mutablePage.frames = () => [mainFrame, childFrame];
  mutablePage.mainFrame = () => mainFrame;
  mutablePage.url = () => "https://chat.qwen.ai/";
  // Top-level document has no puzzle images; geometry must come from the
  // child frame, so a page-level offset computation would fail the solve.
  mutablePage.evaluate = async () => ({
    ok: false,
    reason: "top-level document has no puzzle images",
  });
  return { page, stats };
}

test("captcha solver delegates an iframe-contained Aliyun jigsaw to the puzzle solver", async () => {
  const { page, stats } = iframePuzzlePage(false);
  const captured = captureWarnings();
  try {
    const solved = await solveBaxiaCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 100,
      sliderTimeoutMs: 1_000,
    });
    assert.equal(solved, true);
    assert.equal(stats.mouseUpCalls, 1);
    assert.equal(
      stats.ncWaitForCalls,
      0,
      "puzzle widget is detected before waiting on the NC slider",
    );
    assert.ok(
      captured.warnings.some(
        (warning) =>
          warning.startsWith("✅ [Captcha] aliyun_solve_succeeded") &&
          warning.includes("distance=181"),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("captcha solver notices a late-injected iframe jigsaw while waiting for the NC slider", async () => {
  const { page, stats } = iframePuzzlePage(true);
  const captured = captureWarnings();
  try {
    const solved = await solveBaxiaCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 100,
      sliderTimeoutMs: 1_200,
    });
    assert.equal(solved, true);
    assert.ok(stats.ncWaitForCalls >= 1);
    assert.equal(stats.mouseUpCalls, 1);
    assert.ok(
      captured.warnings.some((warning) =>
        warning.startsWith("✅ [Captcha] aliyun_solve_succeeded"),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("captcha solver handles a standalone NC document without an iframe", async () => {
  let challengeVisible = true;
  const challenge = locator({
    isVisible: () => Promise.resolve(challengeVisible),
  });
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 10, y: 20, width: 40, height: 40 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 40 }),
  });
  const page = pageWithLocators(
    {
      "#nocaptcha": challenge,
      "#baxia-punish": challenge,
      "#nc_1_n1z": slider,
      "#nc_1_n1t": track,
    },
    baxiaFrame(slider, track),
    {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => {
        challengeVisible = false;
      },
    } as unknown as Page["mouse"],
  );
  const captured = captureWarnings();

  try {
    assert.equal(
      await solveBaxiaCaptcha(page, {
        maxAttempts: 1,
        retryDelayMs: 0,
        settleMs: 0,
      }),
      true,
    );
    assert.ok(
      captured.warnings.some(
        (warning) =>
          warning.startsWith("✅ [Captcha] solve_succeeded") &&
          warning.includes("scope=\"top_level\""),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("captcha solver keeps supporting the legacy iframe id", async () => {
  let iframeVisible = true;
  const iframe = locator({ isVisible: () => Promise.resolve(iframeVisible) });
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 10, y: 20, width: 40, height: 40 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 40 }),
  });

  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    // The legacy mock has no outer dialog. The iframe disappearing is the
    // success signal used by older Baxia versions.
    const mouse = {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => {
        iframeVisible = false;
      },
    } as unknown as Page["mouse"];
    const legacyPage = pageWithLocators(
      {
        "iframe#baxia-dialog-content": iframe,
      },
      baxiaFrame(slider, track),
      mouse,
    );

    assert.equal(
      await solveBaxiaCaptcha(legacyPage, {
        maxAttempts: 1,
        retryDelayMs: 0,
        settleMs: 0,
      }),
      true,
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("captcha solver reports a visible dialog without an iframe", async () => {
  const captured = captureWarnings();
  try {
    const page = pageWithLocators(
      {
        ".baxia-dialog": locator({ isVisible: async () => true }),
        "#baxia-dialog-content": locator({ isVisible: async () => true }),
      },
      baxiaFrame(locator(), locator()),
    );

    assert.equal(
      await solveBaxiaCaptcha(page, {
        waitForMs: 0,
        maxAttempts: 1,
      }),
      false,
    );
    // Intermediate detection events are debug-only; the important behavior is
    // that the solver returns false without emitting a false success/failure.
    assert.equal(
      captured.warnings.some((warning) =>
        warning.includes("solve_succeeded"),
      ),
      false,
    );
    assert.equal(
      captured.warnings.some((warning) =>
        warning.includes("solve_failed"),
      ),
      false,
    );
  } finally {
    captured.restore();
  }
});

test("captcha solver reports an iframe with no slider", async () => {
  const captured = captureWarnings();
  try {
    const page = pageWithLocators(
      {
        ".baxia-dialog": locator({ isVisible: async () => true }),
        "#baxia-dialog-content": locator({ isVisible: async () => true }),
        ".baxia-dialog #baxia-dialog-content iframe": locator({
          isVisible: async () => true,
        }),
      },
      baxiaFrame(
        locator({
          waitFor: async () => {
            throw new Error("slider timeout");
          },
        }),
        locator(),
      ),
    );

    assert.equal(
      await solveBaxiaCaptcha(page, {
        waitForMs: 0,
        maxAttempts: 1,
        retryDelayMs: 0,
      }),
      false,
    );
    assert.ok(
      captured.warnings.some(
        (warning) =>
          warning.startsWith("❌ [Captcha] solve_failed") &&
          warning.includes("scope=\"iframe\"") &&
          warning.includes("attempts=1") &&
          warning.includes("reason=\"slider_not_found\""),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("captcha solver recovers from error300/errloading state by clicking the reload link", async () => {
  let refreshClicked = false;
  let sliderVisible = false;

  const refreshLocator = locator({
    isVisible: async () => !sliderVisible,
    waitFor: async () => undefined,
  });
  // Mock click on the reload link makes the slider visible on the next pass
  (refreshLocator as any).click = async () => {
    refreshClicked = true;
    sliderVisible = true;
  };

  const sliderLocator = locator({
    isVisible: async () => sliderVisible,
    waitFor: async () => {
      if (!sliderVisible) throw new Error("slider not visible yet");
    },
    boundingBox: async () => ({ x: 100, y: 100, width: 40, height: 40 }),
  });

  const trackLocator = locator({
    isVisible: async () => true,
    boundingBox: async () => ({ x: 100, y: 100, width: 300, height: 40 }),
  });

  const successLocator = locator({
    isVisible: async () => true,
  });

  const frame = {
    locator: (selector: string) => {
      if (selector.includes("nc_1_refresh") || selector.includes("errloading") || selector.includes("btn_refresh")) {
        return refreshLocator;
      }
      if (selector.includes("nc_1_n1z") || selector.includes(".btn_slide")) {
        return sliderLocator;
      }
      if (selector.includes("nc_1_n1t") || selector.includes(".nc_scale")) {
        return trackLocator;
      }
      if (selector.includes("btn_ok") || selector.includes("nc_ok") || selector.includes("nc_result")) {
        return successLocator;
      }
      return locator();
    },
  } as unknown as FrameLocator;

  const page = pageWithLocators(
    {
      ".baxia-dialog": locator({ isVisible: async () => true }),
      "#baxia-dialog-content": locator({ isVisible: async () => true }),
      ".baxia-dialog #baxia-dialog-content iframe": locator({ isVisible: async () => true }),
    },
    frame,
  );

  const solved = await solveBaxiaCaptcha(page, {
    waitForMs: 0,
    maxAttempts: 2,
    retryDelayMs: 0,
    settleMs: 0,
    sliderTimeoutMs: 50,
  });

  assert.equal(refreshClicked, true, "expected refresh link to be clicked when error state is active");
  assert.equal(solved, true, "expected captcha to be solved after recovering from error state");
});

const QWEN_BASE = "https://chat.qwen.ai";

test("extractBaxiaChallengeUrl reads a protocol-relative punish url", () => {
  const body =
    '{"host":"chat.qwen.ai","action":"captcha","url":"//chat.qwen.ai/_____tmd_____/punish?x5secdata=abc&x5step=2"}';

  assert.equal(
    extractBaxiaChallengeUrl(body, QWEN_BASE),
    "https://chat.qwen.ai/_____tmd_____/punish?x5secdata=abc&x5step=2",
  );
});

test("extractBaxiaChallengeUrl unescapes JSON and HTML wrappers", () => {
  const jsonEscaped =
    '{"url":"https:\/\/chat.qwen.ai\/_____tmd_____\/punish?x5secdata=abc"}';
  assert.equal(
    extractBaxiaChallengeUrl(jsonEscaped, QWEN_BASE),
    "https://chat.qwen.ai/_____tmd_____/punish?x5secdata=abc",
  );

  const metaRefresh =
    '<meta http-equiv="refresh" content="0;url=/_____tmd_____/punish?x5secdata=abc&amp;x5step=2">';
  assert.equal(
    extractBaxiaChallengeUrl(metaRefresh, QWEN_BASE),
    "https://chat.qwen.ai/_____tmd_____/punish?x5secdata=abc&x5step=2",
  );
});

test("extractBaxiaChallengeUrl accepts a punish url identified only by x5secdata", () => {
  const body = '{"url":"https://chat.qwen.ai/punish?x5secdata=abc&action=captcha"}';

  assert.equal(
    extractBaxiaChallengeUrl(body, QWEN_BASE),
    "https://chat.qwen.ai/punish?x5secdata=abc&action=captcha",
  );
});

test("extractBaxiaChallengeUrl never navigates the account page off the Qwen origin", () => {
  const foreignHost =
    '{"url":"https://evil.example.com/_____tmd_____/punish?x5secdata=abc"}';
  assert.equal(extractBaxiaChallengeUrl(foreignHost, QWEN_BASE), null);

  // A non-http scheme can never survive: anything returned is resolved against
  // the Qwen origin, so the account page cannot be sent somewhere else.
  const foreignScheme = '{"url":"javascript:alert(1)/_____tmd_____/punish"}';
  const resolved = extractBaxiaChallengeUrl(foreignScheme, QWEN_BASE);
  assert.ok(resolved === null || resolved.startsWith(`${QWEN_BASE}/`));
});

test("extractBaxiaChallengeUrl returns null for a challenge body without a url", () => {
  assert.equal(
    extractBaxiaChallengeUrl(
      '<!doctype html><meta name="aliyun_waf_aa" content="challenge">',
      QWEN_BASE,
    ),
    null,
  );
  assert.equal(extractBaxiaChallengeUrl("", QWEN_BASE), null);
});

test("challenge recovery opens the punish url before solving", async () => {
  const { solveChallengeOnPage } = await import(
    "../services/captcha-coordinator.ts"
  );

  const visited: string[] = [];
  let currentUrl = "https://chat.qwen.ai/";
  let challengeVisible = false;
  const challenge = locator({ isVisible: async () => challengeVisible });
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 10, y: 20, width: 40, height: 40 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 40 }),
  });

  const page = {
    ...pageWithLocators(
      {
        "#nocaptcha": challenge,
        "#baxia-punish": challenge,
        "#nc_1_n1z": slider,
        "#nc_1_n1t": track,
      },
      baxiaFrame(slider, track),
      {
        move: async () => undefined,
        down: async () => undefined,
        up: async () => {
          challengeVisible = false;
        },
      } as unknown as Page["mouse"],
    ),
    url: () => currentUrl,
    goto: async (url: string) => {
      visited.push(url);
      currentUrl = url;
      // The WAF renders the slider only once the page opens the punish document.
      challengeVisible = url.includes("_____tmd_____");
    },
  } as unknown as Page;

  const captured = captureWarnings();
  try {
    assert.equal(
      await solveChallengeOnPage(
        page,
        "https://chat.qwen.ai/_____tmd_____/punish?x5secdata=abc",
      ),
      true,
    );
  } finally {
    captured.restore();
  }

  assert.deepEqual(visited, [
    "https://chat.qwen.ai/_____tmd_____/punish?x5secdata=abc",
    "https://chat.qwen.ai",
  ]);
  assert.ok(
    captured.warnings.includes(
      '🚪 [Captcha] challenge_opened | source="response_body"',
    ),
  );
});

test("challenge recovery reloads the chat page when the body carries no url", async () => {
  const { solveChallengeOnPage } = await import(
    "../services/captcha-coordinator.ts"
  );

  const visited: string[] = [];
  const page = {
    ...pageWithLocators({}, baxiaFrame(locator(), locator())),
    url: () => "https://chat.qwen.ai/",
    goto: async (url: string) => {
      visited.push(url);
    },
  } as unknown as Page;

  const captured = captureWarnings();
  try {
    assert.equal(await solveChallengeOnPage(page, null, 50), false);
  } finally {
    captured.restore();
  }

  assert.deepEqual(visited, ["https://chat.qwen.ai"]);
  assert.ok(
    captured.warnings.includes(
      '🚪 [Captcha] challenge_opened | source="chat_reload"',
    ),
  );
});

test("recoverBaxiaCaptcha does not kill browser context when page operation times out", async () => {
  const { recoverBaxiaCaptcha } = await import("../services/captcha-coordinator.ts");
  const { registerPlaywrightAccountForTests, unregisterPlaywrightAccountForTests } =
    await import("../services/playwright.ts");

  const accountId = "test-captcha-timeout";
  unregisterPlaywrightAccountForTests(accountId);

  const mockPage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
  };

  registerPlaywrightAccountForTests(accountId, mockPage as any, Date.now());
  try {
    const solved = await recoverBaxiaCaptcha(accountId, "test-label", {
      challengeBody: "<html>challenge</html>",
    });
    assert.strictEqual(solved, false);
  } finally {
    unregisterPlaywrightAccountForTests(accountId);
  }
});

test("withAccountPage respects recoverOnTimeout=false and does not destroy context on timeout", async () => {
  const {
    withAccountPage,
    registerPlaywrightAccountForTests,
    unregisterPlaywrightAccountForTests,
    isPlaywrightInitialized,
  } = await import("../services/playwright.ts");

  const accountId = "test-recover-false-" + Date.now();
  const mockPage = { isClosed: () => false };
  registerPlaywrightAccountForTests(accountId, mockPage as any, Date.now());

  try {
    await assert.rejects(
      () =>
        withAccountPage(
          accountId,
          () => new Promise((resolve) => setTimeout(resolve, 2000)),
          1000,
          5000,
          false,
        ),
    );

    assert.strictEqual(
      isPlaywrightInitialized(accountId),
      true,
      "Account page must remain registered when recoverOnTimeout=false",
    );
  } finally {
    unregisterPlaywrightAccountForTests(accountId);
  }
});

test("aliyun solver rejects visible .puzzle-captcha-result failure overlay", async () => {
  let resultVisible = false;
  const block = locator({ isVisible: async () => true });
  const resultOverlay = locator({
    isVisible: async () => resultVisible,
    getAttribute: async () => "puzzle-captcha-result",
    textContent: async () => "Verification failed. Try again",
  });
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 0, y: 180, width: 48, height: 34 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 0, y: 180, width: 320, height: 24 }),
  });
  const page = {
    ...pageWithLocators(
      {
        ".puzzle-captcha-container": block,
        "#puzzle-captcha-btn": slider,
        ".puzzle-captcha-slider": track,
        ".puzzle-captcha-result": resultOverlay,
      },
      baxiaFrame(locator(), locator()),
      {
        move: async () => undefined,
        down: async () => undefined,
        up: async () => {
          resultVisible = true;
        },
      } as unknown as Page["mouse"],
    ),
    url: () => "https://chat.qwen.ai/api/v2/chat/completions/_____tmd_____/punish?x5secdata=abc",
    evaluate: async () => ({
      ok: true,
      offsetX: 139,
      naturalWidth: 320,
    }),
  } as unknown as Page;

  const captured = captureWarnings();
  try {
    const solved = await solveAliyunWafCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 100,
      waitForMs: 0,
    });

    assert.equal(solved, false);
    assert.ok(
      captured.warnings.some((w) => w.startsWith("❌ [Captcha] aliyun_solve_failed")),
      "failed slide must not be logged as aliyun_solve_succeeded",
    );
    assert.equal(
      captured.warnings.some((w) => w.startsWith("✅ [Captcha] aliyun_solve_succeeded")),
      false,
    );
  } finally {
    captured.restore();
  }
});

function createSyntheticPuzzlePage(opts: {
  bgWidth: number;
  bgHeight: number;
  bgGray: (x: number, y: number) => number;
  pieceWidth: number;
  pieceHeight: number;
  pieceAlpha: (x: number, y: number) => number;
  yOffset: number;
}): Page {
  const bgData = new Uint8ClampedArray(opts.bgWidth * opts.bgHeight * 4);
  for (let y = 0; y < opts.bgHeight; y++) {
    for (let x = 0; x < opts.bgWidth; x++) {
      const g = Math.max(0, Math.min(255, Math.round(opts.bgGray(x, y))));
      const idx = (y * opts.bgWidth + x) * 4;
      bgData[idx] = g;
      bgData[idx + 1] = g;
      bgData[idx + 2] = g;
      bgData[idx + 3] = 255;
    }
  }
  const pcData = new Uint8ClampedArray(opts.pieceWidth * opts.pieceHeight * 4);
  for (let y = 0; y < opts.pieceHeight; y++) {
    for (let x = 0; x < opts.pieceWidth; x++) {
      const idx = (y * opts.pieceWidth + x) * 4;
      pcData[idx] = 128;
      pcData[idx + 1] = 128;
      pcData[idx + 2] = 128;
      pcData[idx + 3] = opts.pieceAlpha(x, y);
    }
  }

  const fakeBg = {
    complete: true,
    naturalWidth: opts.bgWidth,
    naturalHeight: opts.bgHeight,
    clientHeight: opts.bgHeight,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: opts.bgWidth,
      height: opts.bgHeight,
    }),
  };
  const fakePiece = {
    complete: true,
    naturalWidth: opts.pieceWidth,
    naturalHeight: opts.pieceHeight,
    parentElement: { style: { top: `${opts.yOffset}px` } },
    getBoundingClientRect: () => ({
      left: 0,
      top: opts.yOffset,
      width: opts.pieceWidth,
      height: opts.pieceHeight,
    }),
  };

  return {
    evaluate: async (fn: () => Promise<unknown>) => {
      const prevDoc = (globalThis as Record<string, unknown>).document;
      (globalThis as Record<string, unknown>).document = {
        getElementById: (id: string) =>
          id === "puzzle-captcha-question-img" ? fakeBg : null,
        querySelector: (sel: string) =>
          sel.includes("puzzle") ? fakePiece : fakeBg,
        createElement: () => {
          let drawn = bgData;
          return {
            id: "",
            width: 0,
            height: 0,
            getContext: () => ({
              drawImage: (img: unknown) => {
                drawn = img === fakePiece ? pcData : bgData;
              },
              getImageData: () => ({ data: drawn }),
            }),
          };
        },
      };
      try {
        return await fn();
      } finally {
        if (prevDoc === undefined) {
          delete (globalThis as Record<string, unknown>).document;
        } else {
          (globalThis as Record<string, unknown>).document = prevDoc;
        }
      }
    },
  } as unknown as Page;
}

test("computeAliyunPuzzleOffset finds dark cutout despite bright decoy highlights", async () => {
  // 50x50 jigsaw square core [5..44, 5..44] with right protruding knob [45..49, 18..31]
  const inShape = (px: number, py: number) =>
    (px >= 5 && px <= 44 && py >= 5 && py <= 44) ||
    (px >= 45 && px <= 49 && py >= 18 && py <= 31);
  const targetLeft = 183;
  const yOffset = 70;
  const page = createSyntheticPuzzlePage({
    bgWidth: 320,
    bgHeight: 180,
    pieceWidth: 50,
    pieceHeight: 50,
    yOffset,
    pieceAlpha: (px, py) => (inShape(px, py) ? 255 : 0),
    bgGray: (x, y) => {
      // Bright decoy fruit highlight strip around x=115..148
      if (x >= 115 && x <= 148 && y >= 72 && y <= 118) return 248;
      // Dark shadow hole matching the exact jigsaw silhouette at targetLeft=183
      if (inShape(x - targetLeft, y - yOffset)) return 85;
      return 198;
    },
  });

  const res = await computeAliyunPuzzleOffset(page);
  assert.equal(res.ok, true);
  assert.equal(res.naturalWidth, 320);
  assert.ok(
    Math.abs((res.offsetX ?? -1) - targetLeft) <= 2,
    `expected offsetX near ${targetLeft}, got ${res.offsetX}`,
  );
});

test("computeAliyunPuzzleOffset finds bright cutout hole as well", async () => {
  const inShape = (px: number, py: number) =>
    px >= 6 && px <= 43 && py >= 80 && py <= 118;
  const targetLeft = 228;
  const page = createSyntheticPuzzlePage({
    bgWidth: 296,
    bgHeight: 200,
    pieceWidth: 52,
    pieceHeight: 200,
    yOffset: 0,
    pieceAlpha: (px, py) => (inShape(px, py) ? 255 : 0),
    bgGray: (x, y) => (inShape(x - targetLeft, y) ? 230 : 105),
  });

  const res = await computeAliyunPuzzleOffset(page);
  assert.equal(res.ok, true);
  assert.equal(res.naturalWidth, 296);
  assert.ok(
    Math.abs((res.offsetX ?? -1) - targetLeft) <= 2,
    `expected offsetX near ${targetLeft}, got ${res.offsetX}`,
  );
});

test("solveBaxiaCaptcha delegating top-level #puzzle-captcha-btn to Aliyun does not deadlock", async () => {
  let blockVisible = true;
  let dragged = false;
  const block = locator({ isVisible: async () => blockVisible });
  const slider = locator({
    isVisible: async () => blockVisible,
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 0, y: 180, width: 48, height: 34 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 0, y: 180, width: 320, height: 24 }),
  });
  const page = {
    ...pageWithLocators(
      {
        ".puzzle-captcha-container": block,
        "#puzzle-captcha-btn": slider,
        ".puzzle-captcha-slider": track,
        "#nocaptcha": block,
      },
      baxiaFrame(locator(), locator()),
      {
        move: async () => undefined,
        down: async () => undefined,
        up: async () => {
          dragged = true;
          blockVisible = false;
        },
      } as unknown as Page["mouse"],
    ),
    evaluate: async () => ({
      ok: true,
      offsetX: 183,
      naturalWidth: 320,
    }),
  } as unknown as Page;

  // Deadlock guard, not a latency budget: a real deadlock never settles, so the
  // ceiling only has to sit well above the solver's own work (settleMs=100).
  // 2s tripped under a 220s full-suite run where the event loop was saturated;
  // the guard is cleared on completion so it cannot keep the loop alive.
  let deadlockTimer: ReturnType<typeof setTimeout> | undefined;
  const solved = await Promise.race([
    solveBaxiaCaptcha(page, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 100,
      waitForMs: 0,
    }),
    new Promise<never>((_, reject) => {
      deadlockTimer = setTimeout(
        () => reject(new Error("solveBaxiaCaptcha deadlocked")),
        10_000,
      );
    }),
  ]).finally(() => {
    if (deadlockTimer) clearTimeout(deadlockTimer);
  });

  assert.equal(solved, true);
  assert.equal(dragged, true);
});

test("captcha solver recovers from top-level errloading banner (error:i3ijM7) via reload fallback", async () => {
  let errLoadingVisible = true;
  let sliderVisible = false;
  let reloaded = false;
  let challengeVisible = true;

  const reloadBanner = locator({
    isVisible: async () => errLoadingVisible,
  });
  (reloadBanner as any).click = async () => {
    // Clicking the non-link errloading text alone does not clear i3ijM7; page.reload must run.
  };
  const sliderLocator = locator({
    isVisible: async () => sliderVisible,
    waitFor: async () => {
      if (!sliderVisible) throw new Error("slider not visible");
    },
    boundingBox: async () => ({ x: 100, y: 100, width: 42, height: 34 }),
  });
  const trackLocator = locator({
    isVisible: async () => true,
    boundingBox: async () => ({ x: 100, y: 100, width: 300, height: 34 }),
  });

  const page = {
    ...pageWithLocators(
      {
        "#nocaptcha": locator({ isVisible: async () => challengeVisible }),
        "#nc_1_n1z": sliderLocator,
        "#nc_1_n1t": trackLocator,
      },
      baxiaFrame(locator(), locator()),
      {
        move: async () => undefined,
        down: async () => undefined,
        up: async () => {
          challengeVisible = false;
        },
      } as unknown as Page["mouse"],
    ),
    reload: async () => {
      reloaded = true;
      errLoadingVisible = false;
      sliderVisible = true;
    },
  } as unknown as Page;

  // Override locator so BAXIA_RELOAD_SELECTOR resolves reloadBanner and BAXIA_SLIDER_SELECTOR resolves sliderLocator
  const origLocator = page.locator.bind(page);
  (page as any).locator = (selector: string) => {
    if (selector.includes("errloading")) return reloadBanner;
    if (selector.includes("nc_1_n1z") && selector.includes("puzzle-captcha-btn")) {
      return sliderLocator;
    }
    if (selector.includes("nc_1_n1z")) return sliderLocator;
    if (selector.includes("nc_1_n1t")) return trackLocator;
    return origLocator(selector);
  };

  const solved = await solveBaxiaCaptcha(page, {
    waitForMs: 0,
    maxAttempts: 2,
    retryDelayMs: 0,
    settleMs: 0,
    sliderTimeoutMs: 50,
  });

  assert.equal(reloaded, true);
  assert.equal(solved, true);
});

test("solveVisibleCaptcha runs Aliyun puzzle solver only once on #baxia-punish without duplicate pass", async () => {
  let downCalls = 0;
  let upCalls = 0;
  let resultVisible = false;
  const block = locator({ isVisible: async () => true });
  const resultOverlay = locator({
    isVisible: async () => resultVisible,
    getAttribute: async () => "puzzle-captcha-result",
    textContent: async () => "Verification failed. Try again",
  });
  const slider = locator({
    isVisible: async () => true,
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 0, y: 180, width: 48, height: 34 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 0, y: 180, width: 320, height: 24 }),
  });

  const page = {
    ...pageWithLocators(
      {
        ".puzzle-captcha-container": block,
        "#puzzle-captcha-btn": slider,
        ".puzzle-captcha-slider": track,
        ".puzzle-captcha-result": resultOverlay,
        "#nocaptcha": block,
        "#baxia-punish": block,
      },
      baxiaFrame(locator(), locator()),
      {
        move: async () => undefined,
        down: async () => {
          downCalls++;
          resultVisible = false;
        },
        up: async () => {
          upCalls++;
          resultVisible = true;
        },
      } as unknown as Page["mouse"],
    ),
    url: () => "https://chat.qwen.ai/api/v2/chat/completions/_____tmd_____/punish?x5secdata=abc",
    evaluate: async () => ({
      ok: true,
      offsetX: 139,
      naturalWidth: 320,
    }),
  } as unknown as Page;

  const captured = captureWarnings();
  try {
    const solved = await solveVisibleCaptcha(page, {
      maxAttempts: 3,
      waitForMs: 500,
      retryDelayMs: 0,
      settleMs: 50,
    });

    assert.equal(solved, false);
    assert.equal(downCalls, 3, "must run exactly maxAttempts=3 drags, not duplicate into 6");
    assert.equal(upCalls, 3);
    const failedWarnings = captured.warnings.filter((w) =>
      w.startsWith("❌ [Captcha] aliyun_solve_failed"),
    );
    assert.equal(
      failedWarnings.length,
      1,
      `expected single aliyun_solve_failed warning, got ${failedWarnings.length}`,
    );
  } finally {
    captured.restore();
  }
});

test("solveAliyunWafCaptcha calibrates proportional slider ratio mid-drag to hit exact cutout", async () => {
  // Background is 320px wide, cutout sits at x=200.
  // Widget scales slider motion 0.80x relative to pointer travel (250px pointer = 200px piece).
  // Static 200px drag would only reach pieceLeft=160px and fail; mid-drag feedback fixes it.
  const RATIO = 0.8;
  const TARGET_PIECE_LEFT = 200;
  let challengeVisible = true;
  let mouseX = 24;
  let dragStartX: number | null = null;
  let pieceLeftCss = 0;
  let attempts = 0;
  const dragXs: number[] = [];

  const inShape = (px: number, py: number) =>
    px >= 6 && px <= 43 && py >= 70 && py <= 108;
  const bgWidth = 320;
  const bgHeight = 180;
  const pieceWidth = 50;
  const pieceHeight = 180;
  const bgData = new Uint8ClampedArray(bgWidth * bgHeight * 4);
  for (let y = 0; y < bgHeight; y++) {
    for (let x = 0; x < bgWidth; x++) {
      const g = inShape(x - TARGET_PIECE_LEFT, y) ? 60 : 190;
      const idx = (y * bgWidth + x) * 4;
      bgData[idx] = g;
      bgData[idx + 1] = g;
      bgData[idx + 2] = g;
      bgData[idx + 3] = 255;
    }
  }
  const pcData = new Uint8ClampedArray(pieceWidth * pieceHeight * 4);
  for (let y = 0; y < pieceHeight; y++) {
    for (let x = 0; x < pieceWidth; x++) {
      const idx = (y * pieceWidth + x) * 4;
      pcData[idx] = 128;
      pcData[idx + 1] = 128;
      pcData[idx + 2] = 128;
      pcData[idx + 3] = inShape(x, y) ? 255 : 0;
    }
  }

  const fakeBg = {
    complete: true,
    naturalWidth: bgWidth,
    naturalHeight: bgHeight,
    clientHeight: bgHeight,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: bgWidth,
      height: bgHeight,
    }),
  };
  const fakePiece = {
    complete: true,
    naturalWidth: pieceWidth,
    naturalHeight: pieceHeight,
    parentElement: { style: { top: "0px" } },
    getBoundingClientRect: () => ({
      left: pieceLeftCss,
      top: 0,
      width: pieceWidth,
      height: pieceHeight,
    }),
  };

  const block = locator({ isVisible: async () => challengeVisible });
  const slider = locator({
    isVisible: async () => challengeVisible,
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 0, y: 180, width: 48, height: 34 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 0, y: 180, width: 320, height: 24 }),
  });

  const page = {
    ...pageWithLocators(
      {
        ".puzzle-captcha-container": block,
        "#puzzle-captcha-btn": slider,
        ".puzzle-captcha-slider": track,
      },
      baxiaFrame(locator(), locator()),
      {
        move: async (x: number) => {
          mouseX = x;
          if (dragStartX !== null) {
            dragXs.push(x);
            pieceLeftCss = Math.max(0, (mouseX - dragStartX) * RATIO);
          }
        },
        down: async () => {
          attempts++;
          dragStartX = mouseX;
        },
        up: async () => {
          dragStartX = null;
          if (Math.abs(pieceLeftCss - TARGET_PIECE_LEFT) <= 2) {
            challengeVisible = false;
          }
        },
      } as unknown as Page["mouse"],
    ),
    url: () => "https://chat.qwen.ai/_____tmd_____/punish?x5secdata=abc",
    evaluate: async (fn: () => Promise<unknown>) => {
      const prevDoc = (globalThis as Record<string, unknown>).document;
      (globalThis as Record<string, unknown>).document = {
        getElementById: (id: string) =>
          id === "puzzle-captcha-question-img" ? fakeBg : null,
        querySelector: (sel: string) =>
          sel.includes("puzzle") ? fakePiece : fakeBg,
        createElement: () => {
          let drawn = bgData;
          return {
            id: "",
            width: 0,
            height: 0,
            getContext: () => ({
              drawImage: (img: unknown) => {
                drawn = img === fakePiece ? pcData : bgData;
              },
              getImageData: () => ({ data: drawn }),
            }),
          };
        },
      };
      try {
        return await fn();
      } finally {
        if (prevDoc === undefined) {
          delete (globalThis as Record<string, unknown>).document;
        } else {
          (globalThis as Record<string, unknown>).document = prevDoc;
        }
      }
    },
  } as unknown as Page;

  const solved = await solveAliyunWafCaptcha(page, {
    maxAttempts: 2,
    retryDelayMs: 0,
    settleMs: 50,
    waitForMs: 0,
  });

  assert.equal(solved, true, "closed-loop calibration must align piece with hole");
  assert.equal(attempts, 1, "must solve on first attempt");
  assert.ok(
    Math.abs(pieceLeftCss - TARGET_PIECE_LEFT) <= 2,
    `expected pieceLeftCss near ${TARGET_PIECE_LEFT}, got ${pieceLeftCss}`,
  );
  const expectedPointerEnd = 24 + TARGET_PIECE_LEFT / RATIO; // 274
  for (const x of dragXs) {
    assert.ok(x <= expectedPointerEnd + 1, `unexpected overshoot past ${expectedPointerEnd}: ${x}`);
  }
});

test("computeAliyunPuzzleOffset waits for delayed naturalWidth hydration instead of failing immediately", async () => {
  const width = 320;
  const height = 180;
  const pieceWidth = 50;
  const pieceHeight = 50;
  const cutoutLeft = 140;
  const pieceTop = 60;

  const bgBuf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inHole =
        x >= cutoutLeft &&
        x < cutoutLeft + pieceWidth &&
        y >= pieceTop &&
        y < pieceTop + pieceHeight;
      const v = inHole ? 25 : 150;
      const i = (y * width + x) * 4;
      bgBuf[i] = v;
      bgBuf[i + 1] = v;
      bgBuf[i + 2] = v;
      bgBuf[i + 3] = 255;
    }
  }
  const pieceBuf = new Uint8ClampedArray(pieceWidth * pieceHeight * 4);
  for (let y = 0; y < pieceHeight; y++) {
    for (let x = 0; x < pieceWidth; x++) {
      const i = (y * pieceWidth + x) * 4;
      pieceBuf[i] = 150;
      pieceBuf[i + 1] = 150;
      pieceBuf[i + 2] = 150;
      pieceBuf[i + 3] = 255;
    }
  }

  // Simulate DOM quirk where img.complete is true before naturalWidth decodes
  const bgEl: any = {
    complete: true,
    naturalWidth: 0,
    naturalHeight: 0,
    addEventListener: () => {},
    getBoundingClientRect: () => ({ left: 480, top: 150, width, height }),
  };
  const pieceEl: any = {
    complete: true,
    naturalWidth: 0,
    naturalHeight: 0,
    addEventListener: () => {},
    parentElement: { style: { top: `${pieceTop}px`, left: "0px" } },
    getBoundingClientRect: () => ({ left: 480, top: 150 + pieceTop, width: pieceWidth, height: pieceHeight }),
  };
  const timer = setTimeout(() => {
    bgEl.naturalWidth = width;
    bgEl.naturalHeight = height;
    pieceEl.naturalWidth = pieceWidth;
    pieceEl.naturalHeight = pieceHeight;
  }, 120);

  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    getElementById: (id: string) => (id === "puzzle-captcha-question-img" ? bgEl : null),
    querySelector: (sel: string) =>
      sel.includes("puzzle img") ? pieceEl : pieceEl.parentElement,
    createElement: () => ({
      id: "",
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage(img: any) {
          (this as any)._img = img;
        },
        getImageData() {
          return { data: (this as any)._img === bgEl ? bgBuf : pieceBuf };
        },
      }),
    }),
  };

  try {
    const mockPage = {
      evaluate: async (fn: () => any) => await fn(),
    } as unknown as Page;

    const offset = await computeAliyunPuzzleOffset(mockPage);
    assert.equal(offset.ok, true);
    assert.ok(
      typeof offset.offsetX === "number" &&
        Math.abs(offset.offsetX - cutoutLeft) <= 3,
      `expected offset near ${cutoutLeft}, got ${offset.offsetX}`,
    );
  } finally {
    clearTimeout(timer);
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  }
});

test("solveAliyunWafCaptcha skips adjustTargetX rescaling when piece has active CSS transition", async () => {
  const width = 320;
  const height = 180;
  const pieceWidth = 50;
  const pieceHeight = 50;
  const cutoutLeft = 110;
  const pieceTop = 50;

  const bgBuf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inHole =
        x >= cutoutLeft &&
        x < cutoutLeft + pieceWidth &&
        y >= pieceTop &&
        y < pieceTop + pieceHeight;
      const v = inHole ? 20 : 160;
      const i = (y * width + x) * 4;
      bgBuf[i] = v;
      bgBuf[i + 1] = v;
      bgBuf[i + 2] = v;
      bgBuf[i + 3] = 255;
    }
  }
  const pieceBuf = new Uint8ClampedArray(pieceWidth * pieceHeight * 4);
  for (let i = 0; i < pieceWidth * pieceHeight * 4; i += 4) {
    pieceBuf[i] = 160;
    pieceBuf[i + 1] = 160;
    pieceBuf[i + 2] = 160;
    pieceBuf[i + 3] = 255;
  }

  let pieceLeftCss = 480;
  const dragXs: number[] = [];
  let attempts = 0;

  const bgEl: any = {
    complete: true,
    naturalWidth: width,
    naturalHeight: height,
    addEventListener: () => {},
    getBoundingClientRect: () => ({ left: 480, top: 150, width, height }),
  };
  const pieceWrap: any = { style: { top: `${pieceTop}px`, left: "0px" } };
  const pieceEl: any = {
    complete: true,
    naturalWidth: pieceWidth,
    naturalHeight: pieceHeight,
    addEventListener: () => {},
    parentElement: pieceWrap,
    getBoundingClientRect: () => ({
      left: pieceLeftCss,
      top: 150 + pieceTop,
      width: pieceWidth,
      height: pieceHeight,
    }),
  };

  const prevDoc = (globalThis as any).document;
  const prevGetComputedStyle = (globalThis as any).getComputedStyle;
  (globalThis as any).document = {
    exitPointerLock: () => {},
    getElementById: (id: string) => (id === "puzzle-captcha-question-img" ? bgEl : null),
    querySelector: (sel: string) => (sel.includes("puzzle img") ? pieceEl : pieceWrap),
    createElement: () => ({
      id: "",
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage(img: any) {
          (this as any)._img = img;
        },
        getImageData() {
          return { data: (this as any)._img === bgEl ? bgBuf : pieceBuf };
        },
      }),
    }),
  };
  (globalThis as any).getComputedStyle = () => ({ transitionDuration: "0.3s" });

  try {
    let solvedState = false;
    const makeLoc = (
      visFn: () => boolean,
      box: { x: number; y: number; width: number; height: number } | null = null,
    ) => {
      const loc: any = {
        first: () => loc,
        isVisible: async () => visFn(),
        waitFor: async () => undefined,
        boundingBox: async () => box,
      };
      return loc;
    };
    const sliderLoc = makeLoc(
      () => !solvedState,
      { x: 480, y: 345, width: 48, height: 34 },
    );
    const trackLoc = makeLoc(
      () => !solvedState,
      { x: 480, y: 349, width: 320, height: 26 },
    );
    const blockLoc = makeLoc(() => !solvedState);
    const hiddenLoc = makeLoc(() => false);
    const mockPage = {
      isClosed: () => false,
      url: () => "https://chat.qwen.ai/api/v2/chat/completions/_____tmd_____/punish",
      evaluate: async (fn: () => any) => await fn(),
      locator: (selector: string) => {
        if (selector.includes("btn")) return sliderLoc;
        if (selector.includes("slider")) return trackLoc;
        if (selector.includes("result") || selector.includes("success") || selector.includes("fail")) {
          return hiddenLoc;
        }
        return blockLoc;
      },
      frameLocator: () => ({ locator: () => hiddenLoc }),
      mouse: {
        move: async (x: number) => {
          dragXs.push(x);
          // Simulate lagged CSS transition (~15% of pointer travel) that would have
          // triggered a 2.5x overshoot if adjustTargetX were left active.
          pieceLeftCss = 480 + (x - 504) * 0.15;
        },
        down: async () => {},
        up: async () => {
          attempts++;
          solvedState = true;
        },
      },
    } as unknown as Page;

    const solved = await solveAliyunWafCaptcha(mockPage, {
      maxAttempts: 1,
      waitForMs: 0,
      settleMs: 50,
    });
    assert.equal(solved, true);
    assert.equal(attempts, 1);
    const maxDragX = Math.max(...dragXs);
    // Start center is 504; cutoutLeft is ~110 so expected end is <= 617 (no 2.5x overshoot)
    assert.ok(
      maxDragX <= 504 + cutoutLeft + 4,
      `expected drag without transition overshoot, maxDragX=${maxDragX}`,
    );
  } finally {
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
    if (prevGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
    else (globalThis as any).getComputedStyle = prevGetComputedStyle;
  }
});

test("assignConnectOrder resolves row conflicts by global best pair first", () => {
  // target0 and target1 both prefer tile2; the stronger pair (target1=0.95)
  // wins it and target0 falls back to its next best tile5.
  const matrix = [
    [0.1, 0.1, 0.9, 0.1, 0.1, 0.8, 0.1, 0.1, 0.1],
    [0.1, 0.1, 0.95, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
    [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.9, 0.1, 0.1],
    [0.1, 0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
  ];
  assert.deepEqual(assignConnectOrder(matrix), [5, 2, 6, 1]);
  assert.deepEqual(assignConnectOrder([]), []);
});

test("connect-order solver clicks tiles in strip order and clears the widget", async () => {
  let containerVisible = true;
  const clicks: number[] = [];
  let lastX = 0;
  let lastY = 0;
  const hiddenLoc = locator({ isVisible: async () => false });
  const containerLoc = locator({
    isVisible: async () => containerVisible,
  });
  const tileLoc = (index: number) =>
    locator({
      isVisible: async () => containerVisible,
      boundingBox: async () => ({
        x: 80 + index * 10,
        y: 180,
        width: 40,
        height: 40,
      }),
    });
  const matrix = [
    [0.1, 0.1, 0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
    [0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
    [0.1, 0.1, 0.1, 0.1, 0.1, 0.9, 0.1, 0.1, 0.1],
    [0.1, 0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
  ];
  const page = {
    isClosed: () => false,
    url: () =>
      "https://chat.qwen.ai/api/v2/chat/completions/_____tmd_____/punish?x5secdata=abc",
    evaluate: async () => ({ ok: true, matrix }),
    locator: (selector: string) => {
      if (selector.includes("connect-captcha-container")) return containerLoc;
      if (selector.includes("connect-grid-")) {
        const index = Number(selector.split("connect-grid-")[1]);
        return tileLoc(index);
      }
      return hiddenLoc;
    },
    frameLocator: () => ({ locator: () => hiddenLoc }),
    mouse: {
      move: async (x: number, y: number) => {
        lastX = x;
        lastY = y;
      },
      down: async () => undefined,
      up: async () => {
        clicks.push(Math.round((lastX - 100) / 10));
        assert.equal(lastY, 200);
        if (clicks.length === 4) containerVisible = false;
      },
    },
  } as unknown as Page;

  const captured = captureWarnings();
  try {
    const solved = await solveVisibleCaptcha(page, {
      maxAttempts: 1,
      waitForMs: 0,
      retryDelayMs: 0,
      settleMs: 100,
    });
    assert.equal(solved, true);
    assert.deepEqual(clicks, [2, 0, 5, 1], "tiles clicked in strip-target order");
    assert.ok(
      captured.warnings.some((warning) =>
        warning.startsWith("✅ [Captcha] connect_solve_succeeded"),
      ),
    );
  } finally {
    captured.restore();
  }
});

test("detailed solvers report no_challenge (not failed) when nothing is visible", async () => {
  const page = pageWithLocators({}, baxiaFrame(locator(), locator()));

  const baxia = await solveBaxiaCaptchaDetailed(page);
  assert.equal(baxia.outcome, "no_challenge");
  assert.equal(baxia.attemptsRun, 0);
  assert.equal(baxia.interactionsRun, 0);

  const aliyun = await solveAliyunWafCaptchaDetailed(page);
  assert.equal(aliyun.outcome, "no_challenge");
  assert.equal(aliyun.widget, "aliyun");
});

test("captcha watcher never spends failure budget on no-challenge polls", async () => {
  const page = pageWithLocators({}, baxiaFrame(locator(), locator()));
  const watcher = startBaxiaCaptchaWatcher(page, 300, { retryDelayMs: 0 });

  const result = await watcher.result;
  assert.equal(result.status, "timeout");
  assert.equal(result.cycles, 0);
  assert.equal(result.interactions, 0);
  assert.equal(await watcher.promise, false);
});

test("captcha watcher exhausts after two detected-failure cycles with interactions", async () => {
  const visible = () => Promise.resolve(true);
  const slider = locator({
    waitFor: async () => undefined,
    boundingBox: async () => ({ x: 10, y: 20, width: 40, height: 40 }),
  });
  const track = locator({
    boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 40 }),
  });
  let drags = 0;
  const page = pageWithLocators(
    {
      ".baxia-dialog": locator({ isVisible: visible }),
      "#baxia-dialog-content": locator({ isVisible: visible }),
      ".baxia-dialog #baxia-dialog-content iframe": locator({
        isVisible: visible,
      }),
    },
    baxiaFrame(slider, track),
    {
      move: async () => undefined,
      down: async () => {
        drags++;
      },
      up: async () => undefined,
    } as unknown as Page["mouse"],
  );
  const captured = captureWarnings();
  try {
    const watcher = startBaxiaCaptchaWatcher(page, 20_000, {
      maxAttempts: 1,
      retryDelayMs: 0,
      settleMs: 0,
    });
    const result = await watcher.result;
    assert.equal(result.status, "exhausted");
    assert.equal(result.cycles, 2, "exactly the two-cycle failure budget");
    assert.equal(result.attempts, 2, "one attempt per cycle (maxAttempts=1)");
    assert.equal(result.interactions, 2);
    assert.equal(drags, 2);
    assert.equal(await watcher.promise, false);
    assert.ok(
      captured.warnings.some((warning) =>
        warning.startsWith("⏭️ [Captcha] watcher_exhausted"),
      ),
      "exhaustion must be announced on the important log channel",
    );
  } finally {
    captured.restore();
  }
});

test("humanDrag does not let mouse.up mask errors when the page closed mid-drag", async () => {
  let closed = false;
  let upCalls = 0;
  const closingPage = {
    isClosed: () => closed,
    mouse: {
      move: async () => {
        closed = true;
      },
      down: async () => undefined,
      up: async () => {
        upCalls++;
        throw new Error("Target page, context or browser has been closed");
      },
    },
  } as unknown as Page;
  await humanDrag(closingPage, 0, 0, 120, 0, { overshoot: false });
  assert.equal(upCalls, 0, "mouse.up is skipped entirely on a closed page");

  let throwingUpCalls = 0;
  const throwingPage = {
    isClosed: () => false,
    mouse: {
      move: async () => undefined,
      down: async () => undefined,
      up: async () => {
        throwingUpCalls++;
        throw new Error("Target page, context or browser has been closed");
      },
    },
  } as unknown as Page;
  await humanDrag(throwingPage, 0, 0, 120, 0, { overshoot: false });
  assert.equal(throwingUpCalls, 1, "mouse.up attempted once, error swallowed");
});
