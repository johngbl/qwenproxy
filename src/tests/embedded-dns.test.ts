import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TEST_MOCK_QWEN_AUTH = "true";

import {
  parseDohAnswers,
  buildHostResolverRules,
  getHostResolverRules,
  resetEmbeddedDnsCacheForTests,
  buildDnsWireQuery,
  parseDnsWireAnswers,
  selectConsensusAnswer,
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
