import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";

process.env.TEST_MOCK_QWEN_AUTH = "true";

import {
  parseDohAnswers,
  buildHostResolverRules,
  getHostResolverRules,
  resetEmbeddedDnsCacheForTests,
  buildDnsWireQuery,
  parseDnsWireAnswers,
  selectConsensusAnswer,
  resolveHostEarlyExit,
  isRoutablePublicIpv4,
  DEFAULT_DNS_CANDIDATES,
  installNodePinnedLookup,
  EMBEDDED_DNS_HOSTS,
  CAPTCHA_OPEN_WILDCARD_HOST,
  type DnsCandidate,
} from "../core/embedded-dns.ts";
import { buildChromiumLaunchArgs } from "../services/playwright.ts";

test("parseDohAnswers keeps A/CNAME records and normalizes names", () => {
  const records = parseDohAnswers({
    Answer: [
      { name: "chat.qwen.ai.", type: 5, data: "ga-abc.aliyunga0019.com." },
      { name: "ga-abc.aliyunga0019.com.", type: 1, data: "47.87.58.170" },
      { name: "ga-abc.aliyunga0019.com.", type: 1, data: "47.87.8.141" },
      { name: "chat.qwen.ai.", type: 16, data: "\"ignored txt\"" },
      { bogus: true },
    ],
  });
  assert.deepEqual(records, [
    { name: "chat.qwen.ai", type: 5, data: "ga-abc.aliyunga0019.com" },
    { name: "ga-abc.aliyunga0019.com", type: 1, data: "47.87.58.170" },
    { name: "ga-abc.aliyunga0019.com", type: 1, data: "47.87.8.141" },
  ]);
  assert.deepEqual(parseDohAnswers(null), []);
  assert.deepEqual(parseDohAnswers({}), []);
  assert.deepEqual(parseDohAnswers("nope"), []);
});

test("buildHostResolverRules maps the whole CNAME chain to the A pool", () => {
  const rules = buildHostResolverRules(
    new Map([
      [
        "chat.qwen.ai",
        [
          { name: "chat.qwen.ai", type: 5, data: "ga-abc.aliyunga0019.com" },
          { name: "ga-abc.aliyunga0019.com", type: 1, data: "47.87.58.170" },
          { name: "ga-abc.aliyunga0019.com", type: 1, data: "47.87.8.141" },
        ],
      ],
      [
        "auth.qwen.ai",
        [{ name: "auth.qwen.ai", type: 1, data: "47.87.58.170" }],
      ],
    ]),
  );
  assert.equal(
    rules,
    "MAP chat.qwen.ai 47.87.58.170,47.87.8.141, MAP ga-abc.aliyunga0019.com 47.87.58.170,47.87.8.141, MAP auth.qwen.ai 47.87.58.170",
  );
});

test("buildHostResolverRules skips hosts without A records and dedupes names", () => {
  const rules = buildHostResolverRules(
    new Map([
      ["chat.qwen.ai", [{ name: "chat.qwen.ai", type: 5, data: "ga-x.example.com" }]],
      [
        "auth.qwen.ai",
        [
          { name: "auth.qwen.ai", type: 1, data: "1.2.3.4" },
          { name: "auth.qwen.ai", type: 5, data: "auth.qwen.ai" },
        ],
      ],
    ]),
  );
  assert.equal(rules, "MAP auth.qwen.ai 1.2.3.4");
  assert.equal(buildHostResolverRules(new Map()), "");
});

test("getHostResolverRules returns empty when QPX_EMBEDDED_DNS=false", async () => {
  resetEmbeddedDnsCacheForTests();
  const previous = process.env.QPX_EMBEDDED_DNS;
  process.env.QPX_EMBEDDED_DNS = "false";
  try {
    assert.equal(await getHostResolverRules(), "");
  } finally {
    if (previous === undefined) delete process.env.QPX_EMBEDDED_DNS;
    else process.env.QPX_EMBEDDED_DNS = previous;
    resetEmbeddedDnsCacheForTests();
  }
});

test("buildChromiumLaunchArgs appends host-resolver-rules only when provided", () => {
  const viewport = { width: 1280, height: 800 };
  const plain = buildChromiumLaunchArgs(viewport);
  assert.equal(plain.some((a) => a.startsWith("--host-resolver-rules")), false);
  const empty = buildChromiumLaunchArgs(viewport, "");
  assert.equal(empty.some((a) => a.startsWith("--host-resolver-rules")), false);
  const withRules = buildChromiumLaunchArgs(viewport, "MAP chat.qwen.ai 47.87.58.170");
  assert.ok(withRules.includes("--host-resolver-rules=MAP chat.qwen.ai 47.87.58.170"));
});

function encodeWireName(name: string): Buffer {
  const parts = name.split(".").filter(Boolean).map((label) => {
    const buf = Buffer.from(label, "utf8");
    return Buffer.concat([Buffer.from([buf.length]), buf]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function buildWireResponse(): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0);
  header.writeUInt16BE(0x8180, 2); // QR + RD + RA
  header.writeUInt16BE(1, 4); // QD
  header.writeUInt16BE(2, 6); // AN
  const questionName = encodeWireName("chat.qwen.ai");
  const question = Buffer.concat([
    questionName,
    (() => { const b = Buffer.alloc(4); b.writeUInt16BE(1, 0); b.writeUInt16BE(1, 2); return b; })(),
  ]);
  // Answer 1: name = pointer to question (offset 12), CNAME -> ga-x.example.com
  const cnameTarget = encodeWireName("ga-x.example.com");
  const answer1Head = Buffer.alloc(12);
  answer1Head.writeUInt16BE(0xc00c, 0);
  answer1Head.writeUInt16BE(5, 2);
  answer1Head.writeUInt16BE(1, 4);
  answer1Head.writeUInt32BE(300, 6);
  answer1Head.writeUInt16BE(cnameTarget.length, 10);
  // Answer 2: name = pointer to the CNAME rdata (offset: 12 + question + answer1Head)
  const cnameRdataOffset = 12 + question.length + answer1Head.length;
  const answer2Head = Buffer.alloc(12);
  answer2Head.writeUInt16BE(0xc000 | cnameRdataOffset, 0);
  answer2Head.writeUInt16BE(1, 2);
  answer2Head.writeUInt16BE(1, 4);
  answer2Head.writeUInt32BE(300, 6);
  answer2Head.writeUInt16BE(4, 10);
  const answer2Rdata = Buffer.from([47, 87, 58, 170]);
  return Buffer.concat([header, question, answer1Head, cnameTarget, answer2Head, answer2Rdata]);
}

test("buildDnsWireQuery encodes header and question", () => {
  const packet = buildDnsWireQuery("chat.qwen.ai", 0x1234);
  assert.equal(packet.readUInt16BE(0), 0x1234);
  assert.equal(packet.readUInt16BE(2), 0x0100);
  assert.equal(packet.readUInt16BE(4), 1);
  const labels: number[] = [];
  let pos = 12;
  while (packet[pos] !== 0) {
    labels.push(packet[pos]!);
    pos += 1 + packet[pos]!;
  }
  assert.deepEqual(labels, [4, 4, 2]);
});

test("parseDnsWireAnswers handles compression pointers (CNAME + A)", () => {
  const records = parseDnsWireAnswers(buildWireResponse());
  assert.deepEqual(records, [
    { name: "chat.qwen.ai", type: 5, data: "ga-x.example.com" },
    { name: "ga-x.example.com", type: 1, data: "47.87.58.170" },
  ]);
  assert.deepEqual(parseDnsWireAnswers(Buffer.alloc(0)), []);
  assert.deepEqual(parseDnsWireAnswers(Buffer.from([1, 2, 3])), []);
});

test("selectConsensusAnswer prefers the majority answer over a faster outlier", () => {
  const mk = (candidate: string, ms: number, ips: string[]) => ({
    candidate,
    ms,
    ips,
    records: [],
  });
  const selected = selectConsensusAnswer([
    mk("fast-poisoned", 1, ["6.6.6.6"]),
    mk("slow-a", 900, ["47.87.58.170", "47.87.8.141"]),
    mk("fast-b", 40, ["47.87.8.141", "47.87.58.170"]),
  ]);
  assert.equal(selected?.winner.candidate, "fast-b", "fastest inside the consensus group wins");
  assert.deepEqual(selected?.ips, ["47.87.58.170", "47.87.8.141"]);
  assert.equal(selectConsensusAnswer([mk("dead", 2500, [])]), null);
  assert.equal(selectConsensusAnswer([]), null);
});

function fakeCandidates(count: number): DnsCandidate[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: "udp" as const,
    name: `c${i}`,
    server: "1.1.1.1",
  }));
}

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("resolveHostEarlyExit finishes on 3-provider consensus without waiting for stragglers", async () => {
  const host = "chat.qwen.ai";
  const queryFn = async (candidate: DnsCandidate) => {
    const slow = candidate.name === "c5";
    await sleepMs(slow ? 400 : 15);
    return [{ name: host, type: 1, data: slow ? "9.9.9.9" : "1.2.3.4" }];
  };
  const started = Date.now();
  const resolved = await resolveHostEarlyExit(host, fakeCandidates(6), queryFn, {
    deadlineMs: 2_000,
    consensusVotes: 3,
    usableTarget: 99,
  });
  assert.ok(Date.now() - started < 300, "must not wait for the 400ms straggler");
  assert.deepEqual(resolved?.ips, ["1.2.3.4"]);
});

test("resolveHostEarlyExit finishes once enough usable answers are in", async () => {
  const host = "chat.qwen.ai";
  const queryFn = async (candidate: DnsCandidate) => {
    if (candidate.name === "c5") await sleepMs(400);
    const idx = Number(candidate.name.slice(1));
    return [{ name: host, type: 1, data: `203.0.113.${idx + 1}` }];
  };
  const started = Date.now();
  const resolved = await resolveHostEarlyExit(host, fakeCandidates(6), queryFn, {
    deadlineMs: 2_000,
    consensusVotes: 99,
    usableTarget: 5,
  });
  assert.ok(Date.now() - started < 300, "5 usable answers are enough to judge");
  assert.equal(resolved?.ips.length, 1);
});

test("resolveHostEarlyExit returns null at the deadline when nobody answered", async () => {
  const host = "chat.qwen.ai";
  const queryFn = async () => {
    await sleepMs(300);
    return [{ name: host, type: 1, data: "1.2.3.4" }];
  };
  const started = Date.now();
  const resolved = await resolveHostEarlyExit(host, fakeCandidates(3), queryFn, {
    deadlineMs: 80,
  });
  assert.ok(Date.now() - started < 250);
  assert.equal(resolved, null);
});

test("pinned host list covers the browser critical path plus the captcha wildcard anchor", () => {
  for (const host of [
    "chat.qwen.ai",
    "auth.qwen.ai",
    "g.alicdn.com",
    "o.alicdn.com",
    "assets.alicdn.com",
    "ynuf.alipay.com",
    "cf.aliyun.com",
    "static-captcha-sgp.aliyuncs.com",
    "upload.captcha-open-southeast.aliyuncs.com",
  ]) {
    assert.ok(
      (EMBEDDED_DNS_HOSTS as readonly string[]).includes(host),
      `${host} must stay pinned`,
    );
  }
  assert.equal(CAPTCHA_OPEN_WILDCARD_HOST, "*.captcha-open-southeast.aliyuncs.com");
  // Control D UDP must be the unfiltered P0 profile (76.76.2.0), never the
  // Ads & Tracking (P2, 76.76.2.2) filtering profile.
  const controldUdp = DEFAULT_DNS_CANDIDATES.find((c) => c.name === "controld-udp");
  assert.equal(
    controldUdp?.kind === "udp" ? controldUdp.server : undefined,
    "76.76.2.0",
  );
});

test("installNodePinnedLookup pins exact and wildcard hosts and delegates the rest", async () => {
  resetEmbeddedDnsCacheForTests();
  installNodePinnedLookup(
    new Map([
      ["Chat.Qwen.AI.", ["1.2.3.4", "5.6.7.8"]],
      ["*.captcha-open-southeast.aliyuncs.com", ["9.9.9.9"]],
    ]),
  );
  const lookupAll = (host: string): Promise<unknown> =>
    new Promise((resolve, reject) =>
      dns.lookup(host, { all: true }, (error, addresses) =>
        error ? reject(error) : resolve(addresses),
      ),
    );
  const lookupOne = (host: string): Promise<unknown> =>
    new Promise((resolve, reject) =>
      dns.lookup(host, (error, address) => (error ? reject(error) : resolve(address))),
    );
  try {
    assert.deepEqual(await lookupAll("chat.qwen.ai"), [
      { address: "1.2.3.4", family: 4 },
      { address: "5.6.7.8", family: 4 },
    ]);
    assert.equal(await lookupOne("chat.qwen.ai"), "1.2.3.4");
    assert.equal(
      await lookupOne("abc123.captcha-open-southeast.aliyuncs.com"),
      "9.9.9.9",
      "wildcard suffix match",
    );
    const local = await lookupOne("localhost");
    assert.ok(
      local === "127.0.0.1" || local === "::1",
      `non-pinned hosts keep the system path, got ${String(local)}`,
    );
  } finally {
    resetEmbeddedDnsCacheForTests();
  }
});

test("isRoutablePublicIpv4 rejects sinkholes and accepts public CDN answers", () => {
  for (const bad of ["0.0.0.0", "127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "100.64.0.1", "224.0.0.1", "255.255.255.255", "not-an-ip", "1.2.3.999"]) {
    assert.equal(isRoutablePublicIpv4(bad), false, `${bad} must be rejected`);
  }
  for (const good of ["47.87.58.170", "128.14.116.194", "2.18.20.54", "59.82.132.149", "172.32.0.1"]) {
    assert.equal(isRoutablePublicIpv4(good), true, `${good} must be accepted`);
  }
});

test("sinkhole answers never enter resolver rules or win consensus", async () => {
  const rules = buildHostResolverRules(
    new Map([
      [
        "ynuf.alipay.com",
        [
          { name: "ynuf.alipay.com", type: 1, data: "0.0.0.0" },
          { name: "ynuf.alipay.com", type: 1, data: "47.246.182.25" },
        ],
      ],
    ]),
  );
  assert.equal(rules, "MAP ynuf.alipay.com 47.246.182.25");

  // Fast sinkhole answer loses to slower unanimous real answers.
  const host = "ynuf.alipay.com";
  const candidates = fakeCandidates(4);
  const queryFn = async (candidate: DnsCandidate) => {
    if (candidate.name === "c0") {
      await sleepMs(10);
      return [{ name: host, type: 1, data: "0.0.0.0" }];
    }
    await sleepMs(40);
    return [{ name: host, type: 1, data: "47.246.182.25" }];
  };
  const resolved = await resolveHostEarlyExit(host, candidates, queryFn, {
    deadlineMs: 2_000,
    consensusVotes: 3,
    usableTarget: 99,
  });
  assert.deepEqual(resolved?.ips, ["47.246.182.25"]);
});
