/**
 * Embedded DNS for the browser layer.
 *
 * A flaky/slow system resolver on the user's machine (e.g. 1.1.1.1 timing out
 * at 2s, captive ISP DNS) makes chat.qwen.ai loads fail intermittently — the
 * SPA never hydrates, sends never fire, and header capture times out blind
 * even though the account is healthy. The proxy cannot fix the user's OS
 * resolver, but it does not need to: Chromium accepts
 * `--host-resolver-rules` at launch, pinning the critical Qwen hosts to IPs
 * we resolve ourselves, bypassing the system resolver entirely.
 *
 * Resolution races a bench of candidate transports/providers (DoH JSON,
 * DoH wire-format, plain UDP) in parallel from THIS machine, picks the
 * answer a consensus of providers agree on (guards against one poisoned or
 * sinkholed answer), and within that consensus the fastest responder.
 * Availability varies wildly per network — a provider dead here may be the
 * fastest there — so the bench runs at launch time on the user's machine,
 * with results cached for 30 minutes. Any total failure degrades to the
 * system resolver (no rules).
 *
 * Filtering resolvers (ad/tracker blocking profiles) are deliberately NOT
 * candidates: a blocklist that sinkholes Aliyun telemetry/AWSC beacon
 * domains breaks device-fingerprint collection and raises the risk score —
 * the opposite of what this layer exists for. Only unfiltered resolvers
 * are used. Opt out with QPX_EMBEDDED_DNS=false; prepend a custom DoH
 * endpoint with QPX_DOH_URL.
 */

import dns from "node:dns";
import crypto from "node:crypto";

export interface DohAnswerRecord {
  name: string;
  type: number;
  data: string;
}

const DNS_A = 1;
const DNS_CNAME = 5;

/** Hosts whose resolution the capture/completion flow critically depends on. */
export const EMBEDDED_DNS_HOSTS = ["chat.qwen.ai", "auth.qwen.ai"] as const;

interface DohJsonCandidate {
  kind: "doh-json";
  name: string;
  endpoint: string;
}

interface DohWireCandidate {
  kind: "doh-wire";
  name: string;
  endpoint: string;
}

interface UdpCandidate {
  kind: "udp";
  name: string;
  server: string;
}

export type DnsCandidate = DohJsonCandidate | DohWireCandidate | UdpCandidate;

export const DEFAULT_DNS_CANDIDATES: readonly DnsCandidate[] = [
  { kind: "doh-json", name: "cloudflare", endpoint: "https://cloudflare-dns.com/dns-query" },
  { kind: "doh-json", name: "google", endpoint: "https://dns.google/resolve" },
  { kind: "doh-wire", name: "controld-free", endpoint: "https://freedns.controld.com/dns-query" },
  { kind: "doh-wire", name: "quad9", endpoint: "https://dns.quad9.net/dns-query" },
  { kind: "doh-wire", name: "adguard-unfiltered", endpoint: "https://unfiltered.adguard-dns.com/dns-query" },
  { kind: "doh-wire", name: "mullvad", endpoint: "https://dns.mullvad.net/dns-query" },
  { kind: "udp", name: "controld-udp", server: "76.76.2.2" },
  { kind: "udp", name: "quad9-udp", server: "9.9.9.9" },
  { kind: "udp", name: "adguard-unfiltered-udp", server: "94.140.15.15" },
  { kind: "udp", name: "cloudflare-udp", server: "1.1.1.1" },
  { kind: "udp", name: "google-udp", server: "8.8.8.8" },
];

const CACHE_TTL_MS = 30 * 60 * 1000;
const QUERY_TIMEOUT_MS = 2_500;

function normalizeName(name: string): string {
  return name.trim().replace(/\.$/, "").toLowerCase();
}

// ─── DoH JSON ────────────────────────────────────────────────────────────────

/** Extract A/CNAME records from a DoH JSON response (dns-json shape). */
export function parseDohAnswers(payload: unknown): DohAnswerRecord[] {
  if (!payload || typeof payload !== "object") return [];
  const answer = (payload as { Answer?: unknown }).Answer;
  if (!Array.isArray(answer)) return [];
  const records: DohAnswerRecord[] = [];
  for (const entry of answer) {
    if (!entry || typeof entry !== "object") continue;
    const { name, type, data } = entry as { name?: unknown; type?: unknown; data?: unknown };
    if (typeof name !== "string" || typeof type !== "number" || typeof data !== "string") continue;
    if (type !== DNS_A && type !== DNS_CNAME) continue;
    records.push({ name: normalizeName(name), type, data: normalizeName(data) });
  }
  return records;
}

// ─── DoH wire format (RFC 8484) ──────────────────────────────────────────────

/** Build a minimal A-query DNS wire packet for `host`. */
export function buildDnsWireQuery(host: string, id: number): Buffer {
  const labels = normalizeName(host).split(".").filter(Boolean);
  const qname = Buffer.concat([
    ...labels.map((label) => {
      const buf = Buffer.from(label, "utf8");
      return Buffer.concat([Buffer.from([buf.length]), buf]);
    }),
    Buffer.from([0]),
  ]);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id & 0xffff, 0);
  header.writeUInt16BE(0x0100, 2); // RD=1
  header.writeUInt16BE(1, 4); // QDCOUNT
  const question = Buffer.alloc(4);
  question.writeUInt16BE(DNS_A, 0);
  question.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, qname, question]);
}

function readWireName(packet: Buffer, offset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let nextOffset = offset;
  for (let hops = 0; hops < 128; hops++) {
    if (pos >= packet.length) throw new Error("name out of bounds");
    const len = packet[pos]!;
    if (len === 0) {
      if (!jumped) nextOffset = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= packet.length) throw new Error("pointer out of bounds");
      const pointer = ((len & 0x3f) << 8) | packet[pos + 1]!;
      if (!jumped) nextOffset = pos + 2;
      jumped = true;
      pos = pointer;
      continue;
    }
    if ((len & 0xc0) !== 0) throw new Error("invalid label type");
    const label = packet.subarray(pos + 1, pos + 1 + len).toString("utf8");
    labels.push(label);
    pos += 1 + len;
  }
  return { name: labels.join(".").toLowerCase(), nextOffset };
}

/** Parse A/CNAME answers from a DNS wire-format message. */
export function parseDnsWireAnswers(packet: Buffer): DohAnswerRecord[] {
  if (packet.length < 12) return [];
  const qdCount = packet.readUInt16BE(4);
  const anCount = packet.readUInt16BE(6);
  let pos = 12;
  for (let i = 0; i < qdCount; i++) {
    const { nextOffset } = readWireName(packet, pos);
    pos = nextOffset + 4;
    if (pos > packet.length) return [];
  }
  const records: DohAnswerRecord[] = [];
  for (let i = 0; i < anCount; i++) {
    if (pos >= packet.length) break;
    const { name, nextOffset } = readWireName(packet, pos);
    pos = nextOffset;
    if (pos + 10 > packet.length) break;
    const type = packet.readUInt16BE(pos);
    const rdLength = packet.readUInt16BE(pos + 8);
    const rdataStart = pos + 10;
    if (rdataStart + rdLength > packet.length) break;
    if (type === DNS_A && rdLength === 4) {
      const data = [...packet.subarray(rdataStart, rdataStart + 4)].join(".");
      records.push({ name, type, data });
    } else if (type === DNS_CNAME) {
      try {
        const { name: target } = readWireName(packet, rdataStart);
        records.push({ name, type, data: target });
      } catch {}
    }
    pos = rdataStart + rdLength;
  }
  return records;
}

function toBase64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ─── Candidate transports ────────────────────────────────────────────────────

async function queryDohJson(endpoint: string, host: string): Promise<DohAnswerRecord[]> {
  const url = `${endpoint}?name=${encodeURIComponent(host)}&type=A`;
  const response = await fetch(url, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`DoH ${endpoint} answered ${response.status}`);
  return parseDohAnswers(await response.json().catch(() => null));
}

async function queryDohWire(endpoint: string, host: string): Promise<DohAnswerRecord[]> {
  const id = crypto.randomInt(0, 0x10000);
  const query = buildDnsWireQuery(host, id);
  const url = `${endpoint}?dns=${toBase64Url(query)}`;
  const response = await fetch(url, {
    headers: { accept: "application/dns-message" },
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`DoH ${endpoint} answered ${response.status}`);
  return parseDnsWireAnswers(Buffer.from(await response.arrayBuffer()));
}

async function queryUdp(server: string, host: string): Promise<DohAnswerRecord[]> {
  const resolver = new dns.Resolver();
  resolver.setServers([server]);
  const addresses = await new Promise<string[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolver.cancel();
      } catch {}
      reject(new Error(`UDP ${server} timed out`));
    }, QUERY_TIMEOUT_MS);
    resolver.resolve4(host, (error, addrs) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(addrs);
    });
  });
  return addresses.map((data) => ({ name: normalizeName(host), type: DNS_A, data }));
}

async function queryCandidate(candidate: DnsCandidate, host: string): Promise<DohAnswerRecord[]> {
  switch (candidate.kind) {
    case "doh-json":
      return queryDohJson(candidate.endpoint, host);
    case "doh-wire":
      return queryDohWire(candidate.endpoint, host);
    case "udp":
      return queryUdp(candidate.server, host);
  }
}

// ─── Consensus selection ─────────────────────────────────────────────────────

export interface CandidateAnswer {
  candidate: string;
  ms: number;
  /** Sorted A-record IPs in the answer chain (empty = unusable). */
  ips: string[];
  records: DohAnswerRecord[];
}

function answerIps(records: DohAnswerRecord[], host: string): string[] {
  const ips = new Set<string>();
  const chain = new Set([normalizeName(host)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of records) {
      if (!chain.has(record.name)) continue;
      if (record.type === DNS_CNAME && !chain.has(record.data)) {
        chain.add(record.data);
        grew = true;
      } else if (record.type === DNS_A && /^\d{1,3}(\.\d{1,3}){3}$/.test(record.data)) {
        ips.add(record.data);
      }
    }
  }
  return [...ips].sort();
}

/**
 * Pick the winning answer: the IP set the most candidates agree on (a lone
 * fast-but-wrong answer loses to consensus), fastest candidate breaking
 * ties inside the winning group. Null when nobody answered usefully.
 */
export function selectConsensusAnswer(
  results: CandidateAnswer[],
): { winner: CandidateAnswer; ips: string[] } | null {
  const usable = results.filter((r) => r.ips.length > 0);
  if (usable.length === 0) return null;
  const groups = new Map<string, CandidateAnswer[]>();
  for (const result of usable) {
    const key = [...result.ips].sort().join(",");
    const group = groups.get(key) ?? [];
    group.push(result);
    groups.set(key, group);
  }
  let best: CandidateAnswer[] | null = null;
  for (const group of groups.values()) {
    if (
      !best ||
      group.length > best.length ||
      (group.length === best.length &&
        Math.min(...group.map((g) => g.ms)) < Math.min(...best.map((g) => g.ms)))
    ) {
      best = group;
    }
  }
  const winner = [...best!].sort((a, b) => a.ms - b.ms)[0]!;
  return { winner, ips: [...winner.ips].sort() };
}

async function resolveHost(
  host: string,
  candidates: readonly DnsCandidate[],
): Promise<{ winnerName: string; ms: number; ips: string[]; records: DohAnswerRecord[] } | null> {
  const raced = await Promise.all(
    candidates.map(async (candidate) => {
      const started = Date.now();
      try {
        const records = await queryCandidate(candidate, host);
        return {
          candidate: candidate.name,
          ms: Date.now() - started,
          ips: answerIps(records, host),
          records,
        } satisfies CandidateAnswer;
      } catch {
        return { candidate: candidate.name, ms: Number.POSITIVE_INFINITY, ips: [], records: [] } satisfies CandidateAnswer;
      }
    }),
  );
  const selected = selectConsensusAnswer(raced);
  if (!selected) return null;
  return { winnerName: selected.winner.candidate, ms: selected.winner.ms, ips: selected.ips, records: selected.winner.records };
}

function candidateList(): DnsCandidate[] {
  const override = process.env.QPX_DOH_URL?.trim();
  if (!override) return [...DEFAULT_DNS_CANDIDATES];
  return [
    { kind: "doh-json", name: "custom-json", endpoint: override },
    { kind: "doh-wire", name: "custom-wire", endpoint: override },
    ...DEFAULT_DNS_CANDIDATES,
  ];
}

async function resolveHostRules(): Promise<string> {
  const candidates = candidateList();
  const answersByHost = new Map<string, DohAnswerRecord[]>();
  const winners: string[] = [];
  for (const host of EMBEDDED_DNS_HOSTS) {
    const resolved = await resolveHost(host, candidates);
    if (resolved && resolved.ips.length > 0) {
      answersByHost.set(host, resolved.records);
      winners.push(`${host} via ${resolved.winnerName} (${resolved.ms}ms)`);
    }
  }
  if (winners.length > 0) {
    console.log(`🌐 [Playwright] Embedded DNS winners: ${winners.join(", ")}`);
  }
  return buildHostResolverRules(answersByHost);
}

/**
 * Build Chromium `--host-resolver-rules` content from per-host answers.
 * For each queried host, every name in its CNAME chain is mapped to the A
 * records found at the end of the chain (Aliyun GTM answers
 * `chat.qwen.ai CNAME ga-….aliyunga… A <ips>`; Chromium resolves the CNAME
 * target itself, so both names must be pinned).
 */
export function buildHostResolverRules(
  answersByHost: ReadonlyMap<string, DohAnswerRecord[]>,
): string {
  const rules: string[] = [];
  const mapped = new Set<string>();
  for (const [host, records] of answersByHost) {
    const ips = answerIps(records, host);
    if (ips.length === 0) continue;
    const chain: string[] = [normalizeName(host)];
    let current = normalizeName(host);
    for (let hop = 0; hop < 8; hop++) {
      const cname = records.find((r) => r.type === DNS_CNAME && r.name === current);
      if (!cname || chain.includes(cname.data)) break;
      chain.push(cname.data);
      current = cname.data;
    }
    for (const name of chain) {
      if (mapped.has(name)) continue;
      mapped.add(name);
      rules.push(`MAP ${name} ${ips.join(",")}`);
    }
  }
  return rules.join(", ");
}

interface EmbeddedDnsCache {
  rules: string;
  resolvedAt: number;
  inFlight: Promise<string> | null;
}

let cache: EmbeddedDnsCache = { rules: "", resolvedAt: 0, inFlight: null };

export function resetEmbeddedDnsCacheForTests(): void {
  cache = { rules: "", resolvedAt: 0, inFlight: null };
}

/**
 * Host-resolver rules for the next browser launch, or "" to use system DNS.
 * Never throws: any resolution failure degrades to the system resolver.
 */
export async function getHostResolverRules(): Promise<string> {
  if (process.env.QPX_EMBEDDED_DNS === "false") return "";
  const now = Date.now();
  if (cache.rules && now - cache.resolvedAt < CACHE_TTL_MS) return cache.rules;
  if (cache.inFlight) return cache.inFlight;
  cache.inFlight = (async () => {
    try {
      const rules = await resolveHostRules();
      if (rules) {
        cache = { rules, resolvedAt: Date.now(), inFlight: null };
        console.log(`🌐 [Playwright] Embedded DNS rules resolved via DoH: ${rules}`);
        return rules;
      }
      cache.inFlight = null;
      return cache.rules;
    } catch {
      cache.inFlight = null;
      return cache.rules;
    }
  })();
  return cache.inFlight;
}
