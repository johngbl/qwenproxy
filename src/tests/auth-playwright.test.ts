import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getDatabase } from "../core/database.ts";
import { invalidateAccountsCache } from "../core/accounts.ts";

const originalMockAuth = process.env.TEST_MOCK_QWEN_AUTH;
const originalQwenAccounts = process.env.QWEN_ACCOUNTS;

function snapshotAccounts(): any[] {
  return getDatabase()
    .prepare("SELECT id, email, password, cooldown_until, cooldown_reason FROM accounts")
    .all() as any[];
}

function restoreAccounts(rows: any[]): void {
  const db = getDatabase();
  db.prepare("DELETE FROM accounts").run();
  const insert = db.prepare(
    "INSERT INTO accounts (id, email, password, cooldown_until, cooldown_reason) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(
      row.id,
      row.email,
      row.password,
      row.cooldown_until ?? 0,
      row.cooldown_reason ?? null,
    );
  }
  invalidateAccountsCache();
}

afterEach(() => {
  if (originalMockAuth === undefined) delete process.env.TEST_MOCK_QWEN_AUTH;
  else process.env.TEST_MOCK_QWEN_AUTH = originalMockAuth;

  if (originalQwenAccounts === undefined) delete process.env.QWEN_ACCOUNTS;
  else process.env.QWEN_ACCOUNTS = originalQwenAccounts;

  invalidateAccountsCache();
});

test("auth-playwright: mock mode returns complete headers", async () => {
  process.env.TEST_MOCK_QWEN_AUTH = "true";
  const { getBasicHeaders, getQwenHeaders, isAuthMockEnabled } = await import(
    "../services/auth-playwright.ts"
  );

  assert.equal(isAuthMockEnabled(), true);

  const basic = await getBasicHeaders();
  assert.equal(basic.cookie, "token=mock");
  assert.equal(basic.userAgent, "mock");
  assert.equal(basic.bxV, "2.5.37");
  assert.equal(basic.bxUa, "mock-bx-ua");
  assert.equal(basic.bxUmidtoken, "mock-bx-umidtoken");

  const full = await getQwenHeaders(true);
  assert.equal(full.headers.cookie, "token=mock");
  assert.equal(full.headers["bx-ua"], "mock-bx-ua");
  assert.equal(full.parentMessageId, null);
});

test("auth-playwright: requires configured account outside mock mode", async () => {
  const existing = snapshotAccounts();
  delete process.env.TEST_MOCK_QWEN_AUTH;
  delete process.env.QWEN_ACCOUNTS;

  try {
    restoreAccounts([]);
    const { getBasicHeaders } = await import("../services/auth-playwright.ts");
    await assert.rejects(
      () => getBasicHeaders(),
      /No Qwen accounts configured/,
    );
  } finally {
    restoreAccounts(existing);
  }
});

test("auth-playwright: only a parseable JWT expiry triggers proactive refresh", async () => {
  const { isTokenExpiringSoon } = await import("../services/auth-playwright.ts");
  const now = Math.floor(Date.now() / 1000);
  const token = (exp: number) =>
    `header.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;

  assert.equal(isTokenExpiringSoon("token=opaque-qwen-session"), false);
  assert.equal(isTokenExpiringSoon("session=without-token"), false);
  assert.equal(isTokenExpiringSoon("token=not.a.valid.jwt"), false);
  assert.equal(isTokenExpiringSoon(`token=${token(now + 60)}`), true);
  assert.equal(isTokenExpiringSoon(`token=${token(now - 1)}`), true);
  assert.equal(isTokenExpiringSoon(`token=${token(now + 3600)}`), false);
});

test("auth-playwright: getCookies with forceFresh bypasses cookie cache and respects freshness", async () => {
  const { getCookies, registerPlaywrightAccountForTests, unregisterPlaywrightAccountForTests } = await import("../services/playwright.ts");
  const accountId = "test-cookie-freshness-" + Date.now();
  let currentToken = "token=old-token";
  const mockPage = {
    isClosed: () => false,
    context: () => ({
      cookies: async () => [{ name: "token", value: currentToken.replace("token=", "") }],
    }),
  };

  registerPlaywrightAccountForTests(accountId, mockPage as any, Date.now());

  try {
    // 1. Initial getCookies populates cache
    const first = await getCookies(accountId);
    assert.equal(first, "token=old-token");

    // 2. Token changes in the browser context
    currentToken = "token=new-refreshed-token";

    // 3. Normal getCookies without forceFresh should still return cached old-token
    const cached = await getCookies(accountId);
    assert.equal(cached, "token=old-token", "must hit cache when forceFresh is not set");

    // 4. forceFresh=true must bypass the cache and return the fresh token
    const fresh = await getCookies(accountId, true);
    assert.equal(fresh, "token=new-refreshed-token", "forceFresh must retrieve new token from context");
  } finally {
    unregisterPlaywrightAccountForTests(accountId);
  }
});

test("playwright header capture rejects empty headers and timeouts", async () => {
  const { captureQwenHeaders, hasRequiredQwenHeaders } = await import(
    "../services/playwright.ts"
  );

  assert.equal(hasRequiredQwenHeaders({}), false);
  assert.equal(
    hasRequiredQwenHeaders({
      cookie: "token=x",
      "user-agent": "ua",
      "bx-v": " ",
    }),
    false,
  );
  assert.equal(
    hasRequiredQwenHeaders({
      cookie: "token=x",
      "user-agent": "ua",
      "bx-v": "2.5.37",
    }),
    true,
  );

  let timeoutUnroutes = 0;
  const timeoutPage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async () => {},
    unroute: async () => {
      timeoutUnroutes++;
    },
    goto: () => new Promise<void>(() => {}),
  };
  await assert.rejects(
    () => captureQwenHeaders("test-header-timeout", timeoutPage as any, 20),
    /timed out/,
  );
  assert.equal(timeoutUnroutes, 1);

  let incompleteUnroutes = 0;
  const incompletePage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async (_pattern: string, handler: any) => {
      await handler(
        { abort: async () => {} },
        { headers: () => ({ "bx-ua": "present" }) },
      );
    },
    unroute: async () => {
      incompleteUnroutes++;
    },
  };
  await assert.rejects(
    () => captureQwenHeaders("test-header-incomplete", incompletePage as any, 20),
    /incomplete anti-fraud headers/,
  );
  assert.equal(incompleteUnroutes, 1);
});

test("playwright header capture gives up shortly after a send that fires no request", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  const invisible = {
    first: () => invisible,
    isVisible: async () => false,
    waitFor: async () => undefined,
    boundingBox: async () => null,
  };
  const silentPage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: () => invisible,
    frameLocator: () => ({ locator: () => invisible }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: { press: async () => {} },
  };

  const startedAt = Date.now();
  await assert.rejects(
    // The overall budget is 30s; the send completes but no completion request
    // ever arrives, so only the trigger grace period may be spent.
    () => captureQwenHeaders("test-header-silent", silentPage as any, 30_000, 50),
    /timed out/,
  );
  assert.ok(
    Date.now() - startedAt < 15_000,
    "capture must not wait out the full header budget after the send",
  );
});
test("playwright header capture reloads instead of hanging when the chat input never appears", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  // A WAF interstitial / punish document renders no chat input. The old code
  // called page.focus directly, which waited out Playwright's 60s page default
  // per attempt and cooled the account with AuthInitFailed.
  const inputWaits: number[] = [];
  const state = { gotos: 0, focuses: 0 };
  const notFound = {
    first: () => notFound,
    isVisible: async () => false,
    waitFor: async (opts: any) => {
      inputWaits.push(opts?.timeout ?? -1);
      throw new Error("Timeout exceeded waiting for locator");
    },
    boundingBox: async () => null,
  };
  const blockedPage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async () => {},
    unroute: async () => {},
    goto: async () => {
      state.gotos++;
    },
    locator: () => notFound,
    frameLocator: () => ({ locator: () => notFound }),
    focus: async () => {
      state.focuses++;
    },
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: { press: async () => {} },
  };

  await assert.rejects(
    () => captureQwenHeaders("test-header-no-input", blockedPage as any, 30_000, 50),
    /timed out/,
  );

  // Every attempt must bound the input wait well under the 60s page default.
  assert.ok(inputWaits.length >= 3, `expected per-attempt waits, got ${inputWaits.length}`);
  assert.ok(
    inputWaits.every((t) => t > 0 && t <= 15_000),
    `input wait must be bounded to <=15s, got ${JSON.stringify(inputWaits)}`,
  );
  assert.equal(state.focuses, 0, "focus must not be attempted on a page with no input");
  assert.equal(
    state.gotos,
    3,
    "a page with no chat input has no warm SDK state to protect: every attempt reloads",
  );
});

test("playwright header capture fails fast when the page sits on the login screen without credentials", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  // The account has no stored credentials: the triggerSend must detect the
  // auth URL and fail with a clear diagnosis instead of burning the 3 trigger
  // attempts typing into a nonexistent chat input.
  const authPage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/auth",
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: () => ({
      first: () => ({
        isVisible: async () => false,
        waitFor: async () => undefined,
      }),
      isVisible: async () => false,
      waitFor: async () => undefined,
    }),
    frameLocator: () => ({ locator: () => ({
      first: () => ({
        isVisible: async () => false,
        waitFor: async () => undefined,
      }),
      isVisible: async () => false,
      waitFor: async () => undefined,
    }) }),
    focus: async () => {
      throw new Error("must not focus the chat input on the login screen");
    },
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: { press: async () => {} },
  };

  await assert.rejects(
    () => captureQwenHeaders("test-header-auth", authPage as any, 5_000, 50),
    /session expired and no credentials available for re-login/,
  );
});

/**
 * Fake page whose send produces one completion request per attempt, with the
 * headers taken from `headerSets` in order (the last entry repeats).
 */
function makeRetriggerPage(headerSets: Record<string, string>[]) {
  const invisible = {
    first: () => invisible,
    isVisible: async () => false,
    waitFor: async () => undefined,
    boundingBox: async () => null,
  };
  const state = { sends: 0, unroutes: 0, aborts: 0 };
  let handler: any;

  const page = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async (_pattern: string, routeHandler: any) => {
      handler = routeHandler;
    },
    unroute: async () => {
      state.unroutes++;
    },
    goto: async () => {},
    locator: () => invisible,
    frameLocator: () => ({ locator: () => invisible }),
    focus: async () => {
      // Stands in for the completion request the previous/next send fires: one
      // interception per trigger attempt, at a point the attempt is still alive.
      const headers = headerSets[Math.min(state.sends, headerSets.length - 1)];
      state.sends++;
      await handler(
        {
          abort: async () => {
            state.aborts++;
          },
        },
        { headers: () => headers },
      );
    },
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: { press: async () => {} },
  };

  return { page, state };
}

test("playwright header capture re-triggers the send after incomplete headers", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  // First interception lacks the required cookie/UA/bx-v trio (the SDK had
  // not attached them yet); the re-triggered send carries the complete set.
  const { page, state } = makeRetriggerPage([
    { "bx-ua": "present" },
    {
      cookie: "token=x",
      "user-agent": "ua",
      "bx-v": "2.5.37",
      "bx-ua": "present",
      "bx-umidtoken": "present",
    },
  ]);

  // 30s budget: the two hard-coded 2s sleeps in the trigger sequence plus the
  // settle delay have to fit, the grace window never should.
  await captureQwenHeaders("test-header-retrigger", page as any, 30_000, 50);

  assert.equal(state.sends, 2, "the incomplete interception must cost one extra send");
  assert.equal(state.aborts, 2, "no intercepted request may reach Qwen");
  assert.equal(state.unroutes, 1);
});

test("playwright header capture stops re-triggering when headers stay incomplete", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  const { page, state } = makeRetriggerPage([{ "bx-ua": "present" }]);

  const startedAt = Date.now();
  await assert.rejects(
    () => captureQwenHeaders("test-header-retrigger-exhausted", page as any, 30_000, 50),
    /incomplete anti-fraud headers/,
  );
  assert.ok(
    state.sends <= 3,
    `bounded re-triggers expected, got ${state.sends} sends`,
  );
  assert.ok(
    Date.now() - startedAt < 20_000,
    "capture must not keep re-sending for the whole header budget",
  );
  assert.equal(state.unroutes, 1);
});

test("playwright header capture marks the account headers-ready for the rotation gate", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");
  const {
    isAccountHeadersReady,
    unmarkAccountHeadersReady,
  } = await import("../core/account-manager.ts");

  const { page, state } = makeRetriggerPage([
    {
      cookie: "token=x",
      "user-agent": "ua",
      "bx-v": "2.5.37",
      "bx-ua": "present",
      "bx-umidtoken": "present",
    },
  ]);

  try {
    await captureQwenHeaders("test-header-ready", page as any, 30_000, 50);
    assert.equal(
      isAccountHeadersReady("test-header-ready"),
      true,
      "a successful capture must mark the account ready for rotation",
    );
    assert.equal(state.aborts, 1, "no intercepted request may reach Qwen");
  } finally {
    unmarkAccountHeadersReady("test-header-ready");
  }
});

test("auth-playwright: falls back to first configured account when no account id is provided", async () => {
  const existing = snapshotAccounts();
  delete process.env.TEST_MOCK_QWEN_AUTH;
  delete process.env.QWEN_ACCOUNTS;

  try {
    restoreAccounts([
      {
        id: "auth-pw-account",
        email: "auth-pw@example.com",
        password: "secret",
        cooldown_until: 0,
        cooldown_reason: null,
      },
    ]);

    const { getBasicHeaders } = await import("../services/auth-playwright.ts");
    await assert.rejects(
      () => getBasicHeaders(),
      /Playwright not initialized for account: auth-pw-account/,
    );
  } finally {
    restoreAccounts(existing);
  }
});

test("initPlaywrightForAccount: deduplicates concurrent in-flight calls for the same account", async () => {
  const { initPlaywrightForAccount, registerPlaywrightAccountForTests, unregisterPlaywrightAccountForTests } =
    await import("../services/playwright.ts");

  const accountId = "test-dedup-init";
  unregisterPlaywrightAccountForTests(accountId);

  registerPlaywrightAccountForTests(accountId, {} as any, Date.now());
  try {
    const rawAccount = { id: accountId, email: "test@example.com", password: "pwd" };
    const [r1, r2] = await Promise.all([
      initPlaywrightForAccount(rawAccount as any),
      initPlaywrightForAccount(rawAccount as any),
    ]);
    assert.strictEqual(r1, undefined);
    assert.strictEqual(r2, undefined);
  } finally {
    unregisterPlaywrightAccountForTests(accountId);
  }
});

test("refreshAccountToken: backs off per account after repeated refresh failures", async () => {
  const {
    refreshAccountToken,
    registerPlaywrightAccountForTests,
    unregisterPlaywrightAccountForTests,
    resetRefreshTokenBackoffForTests,
  } = await import("../services/playwright.ts");

  const accountId = "test-refresh-backoff";
  resetRefreshTokenBackoffForTests();
  let evalCount = 0;
  const mockPage = {
    isClosed: () => false,
    evaluate: async () => {
      evalCount++;
      return "";
    },
    context: () => ({
      cookies: async () => [],
    }),
  };
  registerPlaywrightAccountForTests(accountId, mockPage as any, Date.now());
  try {
    const first = await refreshAccountToken(accountId);
    assert.equal(first.success, false);
    const firstEvalCount = evalCount;

    // Immediate second attempt must hit backoff without calling page.evaluate again
    const second = await refreshAccountToken(accountId);
    assert.equal(second.success, false);
    assert.match(second.error || "", /backoff/);
    assert.equal(evalCount, firstEvalCount);
  } finally {
    resetRefreshTokenBackoffForTests();
    unregisterPlaywrightAccountForTests(accountId);
  }
});

test("isBrowserUnauthorizedPayload: catches both HTTP 401 and HTTP 200 unauthorized JSON", async () => {
  const { isBrowserUnauthorizedPayload } = await import("../services/qwen.ts");
  assert.equal(isBrowserUnauthorizedPayload(401, "text/plain", "Unauthorized"), true);
  assert.equal(
    isBrowserUnauthorizedPayload(
      200,
      "application/json",
      '{"success":false,"data":{"code":"unauthorized","details":"Your session has expired"}}',
    ),
    true,
  );
  assert.equal(
    isBrowserUnauthorizedPayload(200, "application/json", '{"success":true,"data":{}}'),
    false,
  );
  assert.equal(
    isBrowserUnauthorizedPayload(200, "text/html", "<html><body>hello</body></html>"),
    false,
  );
});

test("getBasicHeaders: fails fast when account is in WafChallenge quarantine", async () => {
  const {
    getBasicHeaders,
    registerPlaywrightAccountForTests,
    unregisterPlaywrightAccountForTests,
  } = await import("../services/playwright.ts");
  const { markAccountRateLimited, clearAccountCooldown } = await import(
    "../core/account-manager.ts"
  );

  const accountId = "test-waf-fail-fast";
  registerPlaywrightAccountForTests(accountId, { isClosed: () => false } as any, Date.now());
  markAccountRateLimited(accountId, 60_000, "WafChallenge", { silent: true });

  try {
    await assert.rejects(
      () => getBasicHeaders(accountId),
      /WafChallenge quarantine/,
    );
  } finally {
    clearAccountCooldown(accountId);
    unregisterPlaywrightAccountForTests(accountId);
  }
});

test("captureQwenHeaders pauses capture deadline while clearing visible challenges", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");
  let routeHandler: ((route: any, request: any) => Promise<void>) | undefined;
  let modalDismissed = false;

  const modalBtn = {
    first: () => modalBtn,
    isVisible: async () => {
      if (modalDismissed) return false;
      // Delay longer than remaining capture budget after openChatPage (~2000ms)
      // to confirm the capture deadline timer and budget pause during clearVisibleChallenge.
      await new Promise((r) => setTimeout(r, 900));
      modalDismissed = true;
      return true;
    },
    click: async () => {},
  };
  const inputLoc = {
    first: () => inputLoc,
    waitFor: async () => undefined,
    focus: async () => {},
  };
  const invisibleLoc = {
    first: () => invisibleLoc,
    isVisible: async () => false,
    waitFor: async () => undefined,
  };

  const page = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async (_pat: string, handler: any) => {
      routeHandler = handler;
    },
    unroute: async () => {},
    goto: async () => {},
    locator: (sel: string) => {
      if (sel.includes("ant-modal-close")) return modalBtn;
      if (sel.includes("textarea")) return inputLoc;
      return invisibleLoc;
    },
    frameLocator: () => ({ locator: () => invisibleLoc }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: {
      press: async () => {
        if (routeHandler) {
          await routeHandler(
            { abort: async () => {}, continue: async () => {} },
            {
              headers: () => ({
                cookie: "token=hdr-tok-ok",
                "user-agent": "Mozilla/5.0",
                "bx-v": "2.5.36",
              }),
              postData: () => null,
            },
          );
        }
      },
    },
  };

  await captureQwenHeaders("test-header-pause-timer", page as any, 2_700, 1_000);
  assert.equal(modalDismissed, true);
});

test("captureQwenHeaders does not force UI re-login when silent token refresh succeeds off auth URL", async () => {
  const {
    captureQwenHeaders,
    registerPlaywrightAccountForTests,
    unregisterPlaywrightAccountForTests,
    resetRefreshTokenBackoffForTests,
  } = await import("../services/playwright.ts");
  const { saveAuthSession, deleteAuthSession } = await import("../core/database.ts");

  const accountId = "test-header-silent-refresh-skip-relogin";
  resetRefreshTokenBackoffForTests();

  const headerPayload = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const validExpPayload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 }),
  ).toString("base64url");
  const refreshedJwt = `${headerPayload}.${validExpPayload}.sig`;

  saveAuthSession(accountId, {
    cookie: "token=expired",
    userAgent: "Mozilla/5.0",
    bxV: "2.5.36",
    refreshToken: "refresh-secret-token",
    tokenExpiresAt: Math.floor(Date.now() / 1000) - 60,
    capturedAt: Date.now(),
  });

  let routeHandler: ((route: any, request: any) => Promise<void>) | undefined;
  let sendCount = 0;

  const inputLoc = {
    first: () => inputLoc,
    waitFor: async () => undefined,
    focus: async () => {},
  };
  const invisibleLoc = {
    first: () => invisibleLoc,
    isVisible: async () => false,
    waitFor: async () => undefined,
  };

  const mockPage: any = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async (_pat: string, handler: any) => {
      routeHandler = handler;
    },
    unroute: async () => {},
    goto: async () => {},
    locator: (sel: string) => (sel.includes("textarea") ? inputLoc : invisibleLoc),
    frameLocator: () => ({ locator: () => invisibleLoc }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    context: () => ({
      cookies: async () => [
        { name: "refresh_token", value: "refresh-secret-token", domain: ".qwen.ai", path: "/" },
      ],
      addCookies: async () => {},
    }),
    evaluate: async (fn: any, arg?: any) => {
      const fnStr = String(fn);
      if (fnStr.includes("/api/v1/auths/")) {
        // Simulate transient false-negative auth probe despite valid refreshed session
        return false;
      }
      if (fnStr.includes("auths/refresh")) {
        return await fn(arg);
      }
      return undefined;
    },
    keyboard: {
      press: async () => {
        sendCount++;
        // Attempt 1 produces no completion request -> attempt 2 hits isSuspectedGuest
        if (sendCount >= 2 && routeHandler) {
          await routeHandler(
            { abort: async () => {}, continue: async () => {} },
            {
              headers: () => ({
                cookie: `token=${refreshedJwt}`,
                "user-agent": "Mozilla/5.0",
                "bx-v": "2.5.36",
              }),
              postData: () => null,
            },
          );
        }
      },
    },
  };

  const origFetch = globalThis.fetch;
  const origStorage = (globalThis as any).localStorage;
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => memStore.set(k, String(v)),
    removeItem: (k: string) => memStore.delete(k),
  };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("auths/refresh")) {
      return new Response(
        JSON.stringify({
          success: true,
          token: refreshedJwt,
          refresh_token: "refresh-secret-token",
          data: {
            token: refreshedJwt,
            refresh_token: "refresh-secret-token",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(input, init);
  }) as any;

  registerPlaywrightAccountForTests(accountId, mockPage, Date.now());
  try {
    // No stored password for accountId: previously, isPageLoggedIn(page, 2000)
    // returning false after a successful refreshAccountToken threw
    // "re-login after session expiry" / "no credentials available".
    await captureQwenHeaders(accountId, mockPage, 10_000, 40);
    assert.equal(sendCount, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (origStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = origStorage;
    resetRefreshTokenBackoffForTests();
    unregisterPlaywrightAccountForTests(accountId);
    deleteAuthSession(accountId);
  }
});

test("getStealthScript skips Aliyun captcha and punish frame URLs to avoid FeiLin freeze", async () => {
  const { getStealthScript } = await import("../services/playwright.ts");
  const { getFingerprintProfile } = await import("../services/fingerprint.ts");
  const script = getStealthScript(getFingerprintProfile("test-stealth-captcha-guard"));
  assert.equal(script.includes("captcha-open"), true);
  assert.equal(script.includes("aliyuncs"), true);
  assert.equal(script.includes("_____tmd_____"), true);
});

test("recoverGuestSessionForCapture fails with a named reason when no credentials are stored", async () => {
  const { recoverGuestSessionForCapture } = await import("../services/playwright.ts");
  const accountId = "test-guest-no-creds";
  const page = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    goto: async () => undefined,
    evaluate: async () => false,
  } as any;

  const result = await recoverGuestSessionForCapture(page, accountId);
  assert.equal(result.ok, false);
  assert.match(result.reason, /no stored credentials/);
});

test("captureQwenHeaders diagnoses a failing /api/v2/chats/new instead of timing out blind", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  const invisible = {
    first: () => invisible,
    isVisible: async () => false,
    waitFor: async () => undefined,
    boundingBox: async () => null,
  };
  const responseHandlers: Array<(r: any) => void> = [];
  const emitChatsNew403 = () => {
    for (const h of responseHandlers) {
      h({
        url: () => "https://chat.qwen.ai/api/v2/chats/new",
        status: () => 403,
        headers: () => ({ "content-type": "application/json" }),
      });
    }
  };
  const page = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async () => {},
    unroute: async () => {},
    on: (_event: string, handler: (r: any) => void) => {
      responseHandlers.push(handler);
    },
    off: (_event: string, handler: (r: any) => void) => {
      const idx = responseHandlers.indexOf(handler);
      if (idx >= 0) responseHandlers.splice(idx, 1);
    },
    // The SPA creates the chat before completing; that call is what fails here.
    goto: async () => {
      emitChatsNew403();
    },
    locator: () => invisible,
    frameLocator: () => ({ locator: () => invisible }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: { press: async () => {} },
  };

  await assert.rejects(
    () => captureQwenHeaders("test-header-chatsnew-403", page as any, 30_000, 50),
    (error: Error) => {
      assert.match(error.message, /timed out/);
      assert.match(error.message, /\/api\/v2\/chats\/new -> 403/);
      return true;
    },
  );
  assert.equal(
    responseHandlers.length,
    0,
    "the chats/new response observer must be removed when the capture settles",
  );
});

test("captureQwenHeaders falls back to Enter when every send-button click fails", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  let enters = 0;
  const throwingBtn = {
    isVisible: async () => true,
    click: async () => {
      throw new Error("element intercepts pointer events");
    },
  };
  const inputLoc = {
    first: () => inputLoc,
    isVisible: async () => true,
    waitFor: async () => undefined,
    focus: async () => {},
    fill: async () => {},
    boundingBox: async () => null,
  };
  const page = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: (sel: string) => (sel.includes("textarea") ? inputLoc : inputLoc),
    frameLocator: () => ({ locator: () => inputLoc }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    // evaluate dispatch: string arg = in-page script (skip), element arg = the
    // disabled check on the send button.
    evaluate: async (fn: any, arg: any) => {
      if (typeof arg === "string") return undefined;
      return fn({
        disabled: false,
        classList: { contains: () => false },
        getAttribute: () => null,
      });
    },
    $: async () => throwingBtn,
    keyboard: {
      press: async (key: string) => {
        if (key === "Enter") enters++;
      },
    },
  };

  // Attempt 1 exercises the click loop (all clicks throw -> Enter fallback);
  // a later attempt may settle via the session probe instead of the grace
  // timeout, so accept either terminal error — the Enter press is the point.
  await assert.rejects(
    () => captureQwenHeaders("test-header-click-fallback", page as any, 30_000, 50),
    /timed out|session expired/,
  );
  assert.ok(
    enters >= 1,
    "a failed click must fall back to Enter instead of being marked sent",
  );
});

test("captureQwenHeaders backs off fast after a recent failure instead of re-entering capture", async () => {
  const { captureQwenHeaders } = await import("../services/playwright.ts");

  const invisible = {
    first: () => invisible,
    isVisible: async () => false,
    waitFor: async () => undefined,
    boundingBox: async () => null,
  };
  const silentPage = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    locator: () => invisible,
    frameLocator: () => ({ locator: () => invisible }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    keyboard: { press: async () => {} },
  };

  await assert.rejects(
    () => captureQwenHeaders("test-header-backoff", silentPage as any, 30_000, 50),
    /timed out/,
  );

  const startedAt = Date.now();
  await assert.rejects(
    () => captureQwenHeaders("test-header-backoff", silentPage as any, 30_000, 50),
    /backing off/,
  );
  assert.ok(
    Date.now() - startedAt < 2_000,
    "the second capture within the backoff window must fail fast, not re-spend the budget",
  );
});

test("collectCaptureStuckDiagnostics surfaces visible onboarding modal text and composer state", async () => {
  const { collectCaptureStuckDiagnostics } = await import(
    "../services/playwright.ts"
  );
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevLoc = (globalThis as any).location;
  const modalEl = {
    innerText: "Welcome to Qwen\nPlease confirm your age to continue",
    textContent: "",
    getClientRects: () => [{}],
  };
  const composer = { value: "a" };
  const sendBtn = {
    disabled: true,
    classList: { contains: () => false },
    getAttribute: () => null,
  };
  (globalThis as any).document = {
    title: "Qwen Chat",
    querySelectorAll: () => [modalEl],
    querySelector: (sel: string) =>
      sel.includes("textarea") ? composer : sendBtn,
  };
  (globalThis as any).window = {
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  (globalThis as any).location = { pathname: "/c/123" };
  try {
    const page = { evaluate: async (fn: any) => fn() } as any;
    const diag = await collectCaptureStuckDiagnostics(page);
    assert.equal(diag?.urlPath, "/c/123");
    assert.deepEqual(diag?.modals, [
      "Welcome to Qwen Please confirm your age to continue",
    ]);
    assert.equal(diag?.composerValueLength, 1);
    assert.equal(diag?.sendDisabled, true);
  } finally {
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
  }
});

test("isPageLoggedIn authenticates via auth.qwen.ai/api/v2/auths/ when /api/v1/auths/ returns 401 and rejects visible guest UI", async () => {
  const { isPageLoggedIn } = await import("../services/playwright.ts");
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevStorage = (globalThis as any).localStorage;
  const prevFetch = globalThis.fetch;

  let controls: any[] = [];
  let v1AuthResponse: any = { status: 401, json: async () => ({ detail: "Unauthorized" }) };
  let v2AuthResponse: any = {
    status: 200,
    json: async () => ({
      success: true,
      data: { id: "user-1", email: "user@example.com", name: "QwenUser" },
    }),
  };

  (globalThis as any).localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  (globalThis as any).window = {
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  (globalThis as any).document = {
    cookie: "",
    querySelectorAll: () => controls,
  };
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("auth.qwen.ai/api/v2/auths/")) {
      return v2AuthResponse;
    }
    if (url.includes("/api/v1/auths/")) {
      return v1AuthResponse;
    }
    if (url.includes("/api/v2/users/user/settings")) {
      return { status: 200, json: async () => ({ success: true }) } as any;
    }
    return { status: 404, json: async () => ({}) } as any;
  }) as any;

  try {
    const fakePage = {
      isClosed: () => false,
      url: () => "https://chat.qwen.ai/",
      evaluate: async (fn: any) => fn(),
    } as any;

    // 1. Authenticated UI + v2/auths/ 200 while /api/v1/auths/ returns 401 -> true
    controls = [{ innerText: "Novo chat", getClientRects: () => [{}] }];
    assert.equal(await isPageLoggedIn(fakePage, 3000), true);

    // 2. Visible Guest UI ("Fazer login" + "Inscrever-se") on / -> false even if API succeeds
    controls = [
      { innerText: "Fazer login", getClientRects: () => [{}] },
      { innerText: "Inscrever-se", getClientRects: () => [{}] },
    ];
    assert.equal(await isPageLoggedIn(fakePage, 3000), false);

    // 3. v2/auths/ returns HTTP 200 with { success: false } and v1 returns 401 -> false
    controls = [];
    v2AuthResponse = {
      status: 200,
      json: async () => ({
        success: false,
        data: { code: "Unauthorized", details: "401 Unauthorized" },
      }),
    };
    assert.equal(await isPageLoggedIn(fakePage, 3000), false);

    // 4. Same-origin /api/v1/auths/ 200 confirms user even when v2 returns Unauthorized
    v1AuthResponse = {
      status: 200,
      json: async () => ({ id: "user-1", email: "user@example.com", name: "QwenUser" }),
    };
    assert.equal(await isPageLoggedIn(fakePage, 3000), true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
    if (prevStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevStorage;
  }
});

test("collectCaptureStuckDiagnostics does not use broad [class*='age' i] selector that matches page/message wrappers", async () => {
  const { collectCaptureStuckDiagnostics } = await import(
    "../services/playwright.ts"
  );
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevLoc = (globalThis as any).location;
  let capturedModalSelector = "";

  (globalThis as any).document = {
    title: "Qwen",
    querySelectorAll: (sel: string) => {
      capturedModalSelector = sel;
      return [];
    },
    querySelector: () => null,
  };
  (globalThis as any).window = {
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  (globalThis as any).location = { pathname: "/" };

  try {
    const page = { evaluate: async (fn: any) => fn() } as any;
    await collectCaptureStuckDiagnostics(page);
    assert.equal(capturedModalSelector.includes('[class*="age" i]'), false);
    assert.equal(capturedModalSelector.includes('[class*="age-confirm" i]'), true);
  } finally {
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
  }
});

test("captureQwenHeaders reloads home page after silent token refresh on non-auth URL", async () => {
  const {
    captureQwenHeaders,
    registerPlaywrightAccountForTests,
    unregisterPlaywrightAccountForTests,
    resetRefreshTokenBackoffForTests,
  } = await import("../services/playwright.ts");
  const { saveAuthSession, deleteAuthSession } = await import("../core/database.ts");

  const accountId = "test-header-reload-after-refresh-" + Date.now();
  const headerPayload = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const validExpPayload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 }),
  ).toString("base64url");
  const refreshedJwt = `${headerPayload}.${validExpPayload}.sig`;

  saveAuthSession(accountId, {
    cookie: "token=expired",
    userAgent: "Mozilla/5.0",
    bxV: "2.5.36",
    refreshToken: "refresh-secret-token",
    tokenExpiresAt: Math.floor(Date.now() / 1000) - 60,
    capturedAt: Date.now(),
  });

  let routeHandler: ((route: any, request: any) => Promise<void>) | undefined;
  const gotoUrls: string[] = [];
  let reloadedAfterRefresh = false;

  const inputLoc = {
    first: () => inputLoc,
    waitFor: async () => undefined,
    focus: async () => {},
  };
  const invisibleLoc = {
    first: () => invisibleLoc,
    isVisible: async () => false,
    waitFor: async () => undefined,
  };

  const mockPage: any = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    route: async (_pat: string, handler: any) => {
      routeHandler = handler;
    },
    unroute: async () => {},
    goto: async (u: string) => {
      gotoUrls.push(u);
      if (gotoUrls.length >= 1) reloadedAfterRefresh = true;
    },
    locator: (sel: string) => (sel.includes("textarea") ? inputLoc : invisibleLoc),
    frameLocator: () => ({ locator: () => invisibleLoc }),
    focus: async () => {},
    fill: async () => {},
    type: async () => {},
    $: async () => null,
    context: () => ({
      cookies: async () => [
        { name: "refresh_token", value: "refresh-secret-token", domain: ".qwen.ai", path: "/" },
      ],
      addCookies: async () => {},
    }),
    evaluate: async (fn: any, arg?: any) => {
      const fnStr = String(fn);
      if (fnStr.includes("/api/v1/auths/")) return false;
      if (fnStr.includes("auths/refresh")) return await fn(arg);
      return undefined;
    },
    keyboard: {
      press: async () => {
        if (reloadedAfterRefresh && routeHandler) {
          await routeHandler(
            { abort: async () => {}, continue: async () => {} },
            {
              headers: () => ({
                cookie: `token=${refreshedJwt}`,
                "user-agent": "Mozilla/5.0",
                "bx-v": "2.5.36",
              }),
              postData: () => null,
            },
          );
        }
      },
    },
  };

  const origFetch = globalThis.fetch;
  const origStorage = (globalThis as any).localStorage;
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => memStore.set(k, String(v)),
    removeItem: (k: string) => memStore.delete(k),
  };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("auths/refresh")) {
      return new Response(
        JSON.stringify({
          success: true,
          token: refreshedJwt,
          refresh_token: "refresh-secret-token",
          data: { token: refreshedJwt, refresh_token: "refresh-secret-token" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(input, init);
  }) as any;

  registerPlaywrightAccountForTests(accountId, mockPage, Date.now());
  try {
    await captureQwenHeaders(accountId, mockPage, 10_000, 40);
    assert.ok(
      gotoUrls.some((u) => u.includes("chat.qwen.ai")),
      "silentRefresh.success on url=/ must reload chat.qwen.ai so React exits Guest UI",
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = origStorage;
    resetRefreshTokenBackoffForTests();
    unregisterPlaywrightAccountForTests(accountId);
    deleteAuthSession(accountId);
  }
});

test("getStealthScript skips Aliyun captcha and punish frame URLs to avoid FeiLin freeze", async () => {
  const { getStealthScript } = await import("../services/playwright.ts");
  const { getFingerprintProfile } = await import("../services/fingerprint.ts");
  const script = getStealthScript(getFingerprintProfile("test-stealth-captcha-guard"));
  assert.equal(script.includes("captcha-open"), true);
  assert.equal(script.includes("aliyuncs"), true);
  assert.equal(script.includes("_____tmd_____"), true);
});

test("recoverGuestSessionForCapture fails with a named reason when no credentials are stored", async () => {
  const { recoverGuestSessionForCapture } = await import("../services/playwright.ts");
  const accountId = "test-guest-no-creds";
  const page = {
    isClosed: () => false,
    url: () => "https://chat.qwen.ai/",
    goto: async () => undefined,
    evaluate: async () => false,
  } as any;

  const result = await recoverGuestSessionForCapture(page, accountId);
  assert.equal(result.ok, false);
  assert.match(result.reason, /no stored credentials/);
});
