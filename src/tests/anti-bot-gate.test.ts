import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

process.env.TEST_MOCK_QWEN_AUTH = "true";

/**
 * The gate ships as an in-page source string, because it has to run inside the
 * account's Chromium page where `window.__baxia__` lives. These tests execute
 * that exact string against a synthetic `__baxia__` store, so what is asserted
 * is the artifact that ships, not a TypeScript mirror of it.
 */
async function installGate(baxia?: unknown) {
  const { ANTI_BOT_GATE_SOURCE } = await import("../services/qwen.ts");
  const sandbox: Record<string, unknown> = {};
  sandbox.globalThis = sandbox;
  if (baxia !== undefined) sandbox.__baxia__ = baxia;
  vm.createContext(sandbox);
  vm.runInContext(ANTI_BOT_GATE_SOURCE, sandbox);
  return sandbox.__qwenProxyAntiBotGate as (
    url: string,
    headers: Record<string, string>,
  ) => { headers: Record<string, string>; source: string; covered: boolean; moduleReady: boolean; bannerLive?: boolean; reason?: string };
}

const completionUrl = "https://chat.qwen.ai/api/v2/chat/completions?chat_id=abc";
const capturedHeaders = {
  accept: "application/json",
  "content-type": "application/json",
  authorization: "Bearer token",
  "bx-ua": "234!stale-banner",
  "bx-umidtoken": "T2gAym-stale-umid",
  "bx-v": "2.5.37",
  source: "web",
};

function readyBaxia(overrides: Record<string, unknown> = {}) {
  return {
    getFYModule: { getUidToken: () => "umid-live" },
    postFYModule: { getFYToken: () => "234!live-banner-minted-now" },
    options: {
      appendTo: "header",
      checkApiPath: (url: string) => url.includes("/api/v2/chat/completions"),
      ...(overrides as Record<string, unknown>),
    },
  };
}

test("anti-bot gate: AWSC ready and URL covered drops the captured banner", async () => {
  const gate = await installGate(readyBaxia());
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "awsc", "AWSC must be allowed to mint the banner");
  assert.equal(result.reason, "ok");
  assert.equal(result.covered, true);
  assert.equal(result.moduleReady, true);
  assert.equal(
    Object.keys(result.headers).some(
      (k) => k.toLowerCase() === "bx-ua" || k.toLowerCase() === "bx-umidtoken",
    ),
    false,
    "the captured pair must be removed so isAppend() is false",
  );
  assert.equal(result.headers["bx-v"], "2.5.37", "other anti-bot metadata must survive");
  assert.equal(result.headers.authorization, "Bearer token");
  assert.equal(result.headers["content-type"], "application/json");
});

test("anti-bot gate: unready AWSC keeps the captured banner", async () => {
  const gate = await installGate({
    options: {
      appendTo: "header",
      checkApiPath: () => true,
    },
  });
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "captured");
  assert.equal(result.moduleReady, false);
  assert.equal(
    result.headers["bx-ua"],
    "234!stale-banner",
    "a request with no banner at all is worse than a replayed one",
  );
});

test("anti-bot gate: a loaded-but-uninitialised FY module keeps the captured banner", async () => {
  // awsc.js installs getFYToken before init completes; it returns a "default"
  // placeholder until then, and that placeholder must never reach the WAF.
  const gate = await installGate({
    getFYModule: { getUidToken: () => "defaultToken1_um_not_loaded@@x" },
    postFYModule: { getFYToken: () => "defaultFY1_fyjs_not_loaded@@x@@1" },
    options: {
      appendTo: "header",
      checkApiPath: () => true,
    },
  });
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "captured");
  assert.equal(result.headers["bx-ua"], "234!stale-banner");
});

test("anti-bot gate: URL outside checkApiPath keeps the captured banner", async () => {
  const gate = await installGate(
    readyBaxia({ checkApiPath: (url: string) => url.includes("/api/v2/files/") }),
  );
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "captured");
  assert.equal(result.reason, "not-covered");
  assert.equal(result.covered, false);
  assert.equal(result.headers["bx-ua"], "234!stale-banner");
});

test("anti-bot gate: paramsType without uab keeps the captured banner", async () => {
  const gate = await installGate(readyBaxia({ paramsType: ["umid"] }));
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "captured");
  assert.equal(result.headers["bx-ua"], "234!stale-banner");
});

test("anti-bot gate: appendTo other than header keeps the captured banner", async () => {
  const gate = await installGate(readyBaxia({ appendTo: "querystring" }));
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "captured");
  assert.equal(result.headers["bx-ua"], "234!stale-banner");
});

test("anti-bot gate: array checkApiPath matches any predicate", async () => {
  const gate = await installGate(
    readyBaxia({
      checkApiPath: [
        () => false,
        (url: string) => url.includes("/api/v2/chat/"),
        () => false,
      ],
    }),
  );
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "awsc");
  assert.equal(result.headers["bx-ua"], undefined);
});

test("anti-bot gate: a throwing predicate does not break the gate", async () => {
  const gate = await installGate(
    readyBaxia({
      checkApiPath: [
        () => {
          throw new Error("boom");
        },
        (url: string) => url.includes("/api/v2/chat/"),
      ],
    }),
  );
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "awsc");
});

test("anti-bot gate: missing __baxia__ store keeps the captured banner", async () => {
  const gate = await installGate({});
  const result = gate(completionUrl, { ...capturedHeaders });

  assert.equal(result.source, "captured");
  assert.equal(result.headers["bx-ua"], "234!stale-banner");
});

test("anti-bot gate: installation is idempotent", async () => {
  const { ANTI_BOT_GATE_SOURCE } = await import("../services/qwen.ts");
  const sandbox: Record<string, unknown> = {};
  sandbox.globalThis = sandbox;
  sandbox.__baxia__ = readyBaxia();
  vm.createContext(sandbox);
  vm.runInContext(ANTI_BOT_GATE_SOURCE, sandbox);
  const first = sandbox.__qwenProxyAntiBotGate;
  vm.runInContext(ANTI_BOT_GATE_SOURCE, sandbox);

  assert.equal(
    sandbox.__qwenProxyAntiBotGate,
    first,
    "re-installing must not replace a live gate (a page may be mid-request)",
  );
});
