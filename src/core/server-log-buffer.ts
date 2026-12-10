/**
 * QwenProxy - Server Log Circular Buffer & Live SSE Broadcast
 * Captures server logs and streams them to connected TUI instances.
 */

import fs from "node:fs";
import path from "node:path";
import { stripAnsi } from "../tui/theme.ts";
import { getServerLogFilePath, getLogsDir, ensureDataDirs, isRunningUnderNodeTest } from "./paths.ts";

export interface ServerLogMessage {
  time: string;
  level: "INFO" | "WARN" | "ERROR";
  message: string;
  _ts?: number;
}

const MAX_LOG_HISTORY = 2000;
const logHistory: ServerLogMessage[] = [];
const subscribers = new Set<(entry: ServerLogMessage) => void>();
let consoleHooked = false;

// ─── On-disk rotation + retention ────────────────────────────────────────────
// `server.log` is always the CURRENT day's file. When the calendar day rolls
// over (or at the first write after a restart against a stale file) it is
// renamed to `server-YYYY-MM-DD.log`; the 20MB size cap splits into
// `server-YYYY-MM-DD.<n>.log`. A retention sweep then deletes dated files
// older than LOG_RETENTION_DAYS (default 14, 0 = keep forever) and enforces
// LOG_RETENTION_MAX_MB total across rotated files (default 512, 0 = off).
// The legacy single `server.log.old` backup is treated as the oldest rotated
// file and ages out through the same sweep.

const LOG_ROTATE_MAX_BYTES = 20 * 1024 * 1024;

export interface LogRetentionConfig {
  retentionDays: number;
  retentionMaxBytes: number;
}

export function parseLogRetentionConfig(
  env: Record<string, string | undefined> = process.env,
): LogRetentionConfig {
  const days = Number.parseInt(env.LOG_RETENTION_DAYS ?? "", 10);
  const maxMb = Number.parseFloat(env.LOG_RETENTION_MAX_MB ?? "");
  return {
    retentionDays: Number.isFinite(days) && days >= 0 ? days : 14,
    retentionMaxBytes:
      Number.isFinite(maxMb) && maxMb > 0 ? Math.round(maxMb * 1024 * 1024) : maxMb === 0 ? 0 : 512 * 1024 * 1024,
  };
}

/** Local-calendar day key, zero-padded so lexicographic order = chronological. */
export function serverLogDateKey(date: Date = new Date()): string {
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${mm}-${dd}`;
}

/** First free dated filename for a rotation on `dateKey` (`server-<date>.log`, then `.<n>.log`). */
export function datedLogFileName(dateKey: string, existing: ReadonlySet<string>): string {
  const base = `server-${dateKey}.log`;
  if (!existing.has(base)) return base;
  for (let n = 1; ; n++) {
    const candidate = `server-${dateKey}.${n}.log`;
    if (!existing.has(candidate)) return candidate;
  }
}

/** Retention cutoff: files strictly older than this day key are expired. */
export function logRetentionCutoffKey(todayKey: string, retentionDays: number): string {
  const [y, m, d] = todayKey.split("-").map((p) => Number.parseInt(p, 10));
  const cutoff = new Date(y, (m || 1) - 1, (d || 1) - (retentionDays - 1));
  return serverLogDateKey(cutoff);
}

const DATED_LOG_PATTERN = /^server-(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.log$/;

interface RotatedLogEntry {
  name: string;
  dateKey: string;
  mtimeMs: number;
  size: number;
}

function listRotatedLogs(logsDir: string): RotatedLogEntry[] {
  const entries: RotatedLogEntry[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(logsDir);
  } catch {
    return entries;
  }
  for (const name of names) {
    const match = DATED_LOG_PATTERN.exec(name);
    const isLegacy = name === "server.log.old";
    if (!match && !isLegacy) continue;
    try {
      const stats = fs.statSync(path.join(logsDir, name));
      if (!stats.isFile()) continue;
      entries.push({
        name,
        dateKey: match ? match[1]! : serverLogDateKey(new Date(stats.mtimeMs)),
        mtimeMs: stats.mtimeMs,
        size: stats.size,
      });
    } catch {}
  }
  return entries;
}

/**
 * Delete rotated logs past the retention window, then (if still over the
 * total-size cap) oldest-first. Returns how many files were removed. The
 * current `server.log` is never touched.
 */
export function sweepRotatedLogs(logsDir: string, config: LogRetentionConfig, now: Date = new Date()): number {
  let deleted = 0;
  let entries = listRotatedLogs(logsDir);
  if (entries.length === 0) return 0;

  if (config.retentionDays > 0) {
    const cutoff = logRetentionCutoffKey(serverLogDateKey(now), config.retentionDays);
    entries = entries.filter((entry) => {
      if (entry.dateKey >= cutoff) return true;
      try {
        fs.unlinkSync(path.join(logsDir, entry.name));
        deleted++;
      } catch {}
      return false;
    });
  }

  if (config.retentionMaxBytes > 0) {
    let total = 0;
    try {
      total += fs.statSync(path.join(logsDir, "server.log")).size;
    } catch {}
    total += entries.reduce((sum, e) => sum + e.size, 0);
    const oldestFirst = [...entries].sort(
      (a, b) => a.dateKey.localeCompare(b.dateKey) || a.mtimeMs - b.mtimeMs,
    );
    for (const entry of oldestFirst) {
      if (total <= config.retentionMaxBytes) break;
      try {
        fs.unlinkSync(path.join(logsDir, entry.name));
        total -= entry.size;
        deleted++;
      } catch {}
    }
  }
  return deleted;
}

let currentLogDateKey = "";
let retentionSweepDone = false;

function rotateCurrentServerLog(filePath: string, forDateKey: string): string | null {
  try {
    const dir = path.dirname(filePath);
    const existing = new Set(fs.readdirSync(dir));
    const target = path.join(dir, datedLogFileName(forDateKey, existing));
    fs.renameSync(filePath, target);
    return path.basename(target);
  } catch {
    return null;
  }
}

function appendServerLogToFile(time: string, level: string, message: string): void {
  if (isRunningUnderNodeTest()) return;
  try {
    const filePath = getServerLogFilePath();
    if (!fs.existsSync(filePath)) {
      ensureDataDirs();
    }
    const dateStr = new Date().toLocaleDateString("pt-BR");
    const todayKey = serverLogDateKey();
    const retention = parseLogRetentionConfig();

    if (fs.existsSync(filePath)) {
      const stats = fs.statSync(filePath);
      if (!currentLogDateKey) {
        currentLogDateKey = serverLogDateKey(new Date(stats.mtimeMs));
      }
      // Day rollover (same process across midnight) or first write against a
      // stale file from a previous day: park it under its date name first.
      if (currentLogDateKey !== todayKey) {
        const rotatedName = rotateCurrentServerLog(filePath, currentLogDateKey);
        const deleted = sweepRotatedLogs(getLogsDir(), retention);
        currentLogDateKey = todayKey;
        retentionSweepDone = true;
        if (rotatedName) {
          fs.appendFileSync(
            filePath,
            `[${dateStr} ${time}] [INFO] Log rotated -> ${rotatedName} (retention ${retention.retentionDays}d, removed ${deleted} expired file(s))\n`,
            "utf-8",
          );
        }
      } else if (stats.size > LOG_ROTATE_MAX_BYTES) {
        const rotatedName = rotateCurrentServerLog(filePath, currentLogDateKey);
        const deleted = sweepRotatedLogs(getLogsDir(), retention);
        if (rotatedName) {
          fs.appendFileSync(
            filePath,
            `[${dateStr} ${time}] [INFO] Log rotated (20MB cap) -> ${rotatedName} (retention ${retention.retentionDays}d, removed ${deleted} expired file(s))\n`,
            "utf-8",
          );
        }
      }
    } else {
      currentLogDateKey = todayKey;
    }

    if (!retentionSweepDone) {
      sweepRotatedLogs(getLogsDir(), retention);
      retentionSweepDone = true;
    }

    const line = `[${dateStr} ${time}] [${level}] ${message}\n`;
    fs.appendFileSync(filePath, line, "utf-8");
  } catch {}
}

export function recordServerLog(level: "INFO" | "WARN" | "ERROR", text: string): void {
  if (!text) return;
  const clean = stripAnsi(text).trim();
  if (!clean) return;

  const time = new Date().toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const lines = clean.split(/\r?\n/);
  for (const raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    // Filter out raw ASCII box frames and border rows
    if (/^[+\-=#]{5,}$/.test(line)) continue;
    if (/^\|\s*\|$/.test(line)) continue;
    if (line.startsWith("|") && line.endsWith("|")) continue;

    // Filter out box remnants
    if (
      line === "QwenProxy" ||
      line === "OpenAI & Anthropic Compatible API" ||
      /^Endpoint\s+http/i.test(line) ||
      /^Port\s+\d+/i.test(line) ||
      /^Accounts\s+\d+\/\d+/i.test(line) ||
      /^API Key\s+/i.test(line) ||
      /^Status\s+●/i.test(line)
    ) {
      continue;
    }

    // Clean redundant leading level tags (e.g. "WARN [Qwen]" -> "[Qwen]")
    // and normalize multi-space gaps after emojis
    line = line
      .replace(/^(?:\[?(?:INFO|WARN|WARNING|ERROR|ERR|DEBUG)\]?\s+)+/i, "")
      .replace(/([\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}]\uFE0F?)\s{2,}/gu, "$1 ");
    if (!line) continue;

    // Prevent identical duplicate logs within the same second or 1.5s window
    const now = Date.now();
    const isDuplicate = logHistory
      .slice(-10)
      .some(
        (entry) =>
          (entry.time === time || (entry._ts && now - entry._ts < 1500)) &&
          entry.level === level &&
          entry.message === line,
      );
    if (isDuplicate) {
      continue;
    }

    const entry: ServerLogMessage = { time, level, message: line, _ts: now };
    logHistory.push(entry);
    if (logHistory.length > MAX_LOG_HISTORY) {
      logHistory.shift();
    }
    appendServerLogToFile(time, level, line);

    for (const sub of subscribers) {
      try {
        sub(entry);
      } catch {}
    }
  }
}

export function getServerLogHistory(): ServerLogMessage[] {
  return logHistory.slice();
}

export function subscribeServerLogStream(cb: (entry: ServerLogMessage) => void): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export function hookServerConsoleForLogging(): void {
  if (consoleHooked) return;
  consoleHooked = true;

  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;

  console.log = (...args: any[]) => {
    origLog(...args);
    recordServerLog("INFO", args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };

  console.info = (...args: any[]) => {
    origInfo(...args);
    recordServerLog("INFO", args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };

  console.warn = (...args: any[]) => {
    origWarn(...args);
    recordServerLog("WARN", args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };

  console.error = (...args: any[]) => {
    origError(...args);
    recordServerLog("ERROR", args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
}
