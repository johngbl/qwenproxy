import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TEST_MOCK_QWEN_AUTH = "true";

import {
  parseLogRetentionConfig,
  serverLogDateKey,
  datedLogFileName,
  logRetentionCutoffKey,
  sweepRotatedLogs,
} from "../core/server-log-buffer.ts";

test("parseLogRetentionConfig defaults to 14 days and 512MB", () => {
  const cfg = parseLogRetentionConfig({});
  assert.equal(cfg.retentionDays, 14);
  assert.equal(cfg.retentionMaxBytes, 512 * 1024 * 1024);
});

test("parseLogRetentionConfig honors env values and zero-disables", () => {
  assert.deepEqual(parseLogRetentionConfig({ LOG_RETENTION_DAYS: "7", LOG_RETENTION_MAX_MB: "100" }), {
    retentionDays: 7,
    retentionMaxBytes: 100 * 1024 * 1024,
  });
  assert.deepEqual(parseLogRetentionConfig({ LOG_RETENTION_DAYS: "0", LOG_RETENTION_MAX_MB: "0" }), {
    retentionDays: 0,
    retentionMaxBytes: 0,
  });
  // Garbage falls back to defaults instead of disabling retention by accident.
  const cfg = parseLogRetentionConfig({ LOG_RETENTION_DAYS: "soon", LOG_RETENTION_MAX_MB: "lots" });
  assert.equal(cfg.retentionDays, 14);
  assert.equal(cfg.retentionMaxBytes, 512 * 1024 * 1024);
});

test("serverLogDateKey zero-pads month and day", () => {
  assert.equal(serverLogDateKey(new Date(2026, 0, 5, 12, 0, 0)), "2026-01-05");
  assert.equal(serverLogDateKey(new Date(2026, 11, 25, 23, 59, 0)), "2026-12-25");
});

test("datedLogFileName picks the first free suffix", () => {
  assert.equal(datedLogFileName("2026-12-10", new Set()), "server-2026-12-10.log");
  assert.equal(
    datedLogFileName("2026-12-10", new Set(["server-2026-12-10.log"])),
    "server-2026-12-10.1.log",
  );
  assert.equal(
    datedLogFileName("2026-12-10", new Set(["server-2026-12-10.log", "server-2026-12-10.1.log"])),
    "server-2026-12-10.2.log",
  );
});

test("logRetentionCutoffKey keeps the last N days including today", () => {
  assert.equal(logRetentionCutoffKey("2026-12-10", 14), "2026-11-27");
  assert.equal(logRetentionCutoffKey("2026-01-05", 14), "2025-12-23");
  assert.equal(logRetentionCutoffKey("2026-12-10", 1), "2026-12-10");
});

function writeFile(dir: string, name: string, content: string, mtime?: Date): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

test("sweepRotatedLogs deletes expired dated files and the legacy .old by age", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qpx-log-sweep-"));
  try {
    const now = new Date(2026, 11, 10, 12, 0, 0); // 2026-12-10 local
    writeFile(dir, "server.log", "current\n");
    writeFile(dir, "server-2026-12-10.log", "today\n");
    writeFile(dir, "server-2026-11-27.log", "cutoff day, kept\n");
    writeFile(dir, "server-2026-11-26.log", "one day too old\n");
    writeFile(dir, "server-2020-01-01.log", "ancient\n");
    writeFile(dir, "server.log.old", "legacy backup\n", new Date(2020, 0, 1));
    writeFile(dir, "unrelated.txt", "keep me\n");

    const deleted = sweepRotatedLogs(dir, { retentionDays: 14, retentionMaxBytes: 0 }, now);

    assert.equal(deleted, 3, "2026-11-26, 2020-01-01 and the legacy .old must go");
    assert.equal(fs.existsSync(path.join(dir, "server.log")), true, "current log is never swept");
    assert.equal(fs.existsSync(path.join(dir, "server-2026-12-10.log")), true);
    assert.equal(fs.existsSync(path.join(dir, "server-2026-11-27.log")), true, "cutoff day itself is kept");
    assert.equal(fs.existsSync(path.join(dir, "server-2026-11-26.log")), false);
    assert.equal(fs.existsSync(path.join(dir, "server-2020-01-01.log")), false);
    assert.equal(fs.existsSync(path.join(dir, "server.log.old")), false);
    assert.equal(fs.existsSync(path.join(dir, "unrelated.txt")), true, "non-log files are untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepRotatedLogs enforces the total-size cap oldest-first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qpx-log-cap-"));
  try {
    const now = new Date(2026, 11, 10, 12, 0, 0);
    writeFile(dir, "server.log", "x".repeat(100));
    writeFile(dir, "server-2026-01-01.log", "x".repeat(100));
    writeFile(dir, "server-2026-01-02.log", "x".repeat(100));

    // Total is 300 bytes; cap at 250 must drop only the oldest rotated file.
    const deleted = sweepRotatedLogs(dir, { retentionDays: 0, retentionMaxBytes: 250 }, now);

    assert.equal(deleted, 1);
    assert.equal(fs.existsSync(path.join(dir, "server-2026-01-01.log")), false);
    assert.equal(fs.existsSync(path.join(dir, "server-2026-01-02.log")), true);
    assert.equal(fs.existsSync(path.join(dir, "server.log")), true, "current log is never deleted by the cap");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepRotatedLogs with retention disabled deletes nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qpx-log-off-"));
  try {
    const now = new Date(2026, 11, 10, 12, 0, 0);
    writeFile(dir, "server-2020-01-01.log", "ancient but kept by config\n");

    const deleted = sweepRotatedLogs(dir, { retentionDays: 0, retentionMaxBytes: 0 }, now);

    assert.equal(deleted, 0);
    assert.equal(fs.existsSync(path.join(dir, "server-2020-01-01.log")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
