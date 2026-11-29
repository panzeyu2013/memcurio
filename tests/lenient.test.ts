/**
 * Boundary tests for the lenient workspace readers (core/lenient.ts).
 *
 * These are the read paths that keep a hand-edited oversize file from breaking
 * the whole read face: the bounded head+tail whole-file read (injection /
 * summary) and the streaming line window (memory_read). The previous coverage
 * only exercised them indirectly through readMemory (R3-P7: ~54% line
 * coverage); this file pins the boundaries directly: missing/empty files, the
 * exact head/tail split and truncation marker, UTF-8 alignment at the tail
 * slice and across the 64 KiB chunk boundary, byte scan caps, line-window
 * semantics (1-based offsets, trailing-newline line count) and the strict
 * 1 MiB oversize flag.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LENIENT_HEAD_BYTES,
  LENIENT_SCAN_BYTES,
  LENIENT_TAIL_BYTES,
  LENIENT_TRUNCATION_MARKER,
  lenientFileStat,
  readLenientLineWindow,
  readLenientText,
} from "../src/core/lenient.js";
import { MAX_WORKSPACE_FILE_BYTES } from "../src/core/workspace.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "memcurio-lenient-"));
  mkdirSync(join(root, "memory"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeMemory(rel: string, body: string | Buffer): void {
  const path = join(root, "memory", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

describe("lenientFileStat", () => {
  test("reports existence, size and the strict oversize flag without throwing", () => {
    expect(lenientFileStat(root, "missing.md")).toEqual({ exists: false, isFile: false, bytes: 0, oversize: false });
    writeMemory("small.md", "hello");
    expect(lenientFileStat(root, "small.md")).toEqual({ exists: true, isFile: true, bytes: 5, oversize: false });
    // A directory is "exists but not a file": the whole-file reader throws on
    // it, the stat probe does not.
    mkdirSync(join(root, "memory", "dir.md"), { recursive: true });
    expect(lenientFileStat(root, "dir.md")).toMatchObject({ exists: true, isFile: false });
    // >1 MiB is the strict threshold (1.05 MiB here, not a multi-GB fixture).
    writeMemory("big.md", "x".repeat(MAX_WORKSPACE_FILE_BYTES + 1024));
    const big = lenientFileStat(root, "big.md");
    expect(big.oversize).toBe(true);
    expect(big.bytes).toBe(MAX_WORKSPACE_FILE_BYTES + 1024);
  });
});

describe("readLenientText (bounded head+tail)", () => {
  test("missing and empty files read as empty, not truncated", () => {
    expect(readLenientText(root, "missing.md")).toEqual({
      text: "",
      bytes: 0,
      truncated: false,
      missing: true,
      oversize: false,
    });
    writeMemory("empty.md", "");
    expect(readLenientText(root, "empty.md")).toEqual({
      text: "",
      bytes: 0,
      truncated: false,
      missing: false,
      oversize: false,
    });
  });

  test("small files are returned whole", () => {
    writeMemory("small.md", "line one\nline two\n");
    const read = readLenientText(root, "small.md");
    expect(read).toEqual({
      text: "line one\nline two\n",
      bytes: 18,
      truncated: false,
      missing: false,
      oversize: false,
    });
  });

  test("a file over fullBytes is served as head + marker + tail", () => {
    const body = "H".repeat(20) + "middle" + "T".repeat(20);
    writeMemory("split.md", body);
    const read = readLenientText(root, "split.md", { fullBytes: 10, headBytes: 6, tailBytes: 5 });
    expect(read.bytes).toBe(body.length);
    expect(read.truncated).toBe(true);
    expect(read.missing).toBe(false);
    expect(read.text.startsWith("H".repeat(6))).toBe(true);
    expect(read.text.endsWith("T".repeat(5))).toBe(true);
    expect(read.text).toContain(LENIENT_TRUNCATION_MARKER);
    expect(read.text).toBe(`${"H".repeat(6)}${LENIENT_TRUNCATION_MARKER}${"T".repeat(5)}`);
  });

  test("the tail slice never starts in the middle of a UTF-8 character", () => {
    // "a" + 10 × "€"(3 bytes) = 31 bytes; a 4-byte tail slice starts inside the
    // last "€", so the alignment helper must skip the continuation bytes.
    const body = "a" + "€".repeat(10);
    writeMemory("utf8.md", body);
    const read = readLenientText(root, "utf8.md", { fullBytes: 5, headBytes: 2, tailBytes: 4 });
    const tail = read.text.slice(read.text.indexOf(LENIENT_TRUNCATION_MARKER) + LENIENT_TRUNCATION_MARKER.length);
    expect(tail).toBe("€");
    expect(tail).not.toContain("\uFFFD");
  });

  test("a real >1 MiB file uses the exported head/tail sizes and flags oversize", () => {
    writeMemory("huge.md", "H".repeat(LENIENT_HEAD_BYTES) + "M".repeat(1024 * 1024) + "T".repeat(LENIENT_TAIL_BYTES));
    const read = readLenientText(root, "huge.md");
    expect(read.truncated).toBe(true);
    expect(read.oversize).toBe(true);
    expect(read.missing).toBe(false);
    expect(read.bytes).toBe(LENIENT_HEAD_BYTES + 1024 * 1024 + LENIENT_TAIL_BYTES);
    expect(read.text.startsWith("H".repeat(LENIENT_HEAD_BYTES))).toBe(true);
    expect(read.text.endsWith("T".repeat(LENIENT_TAIL_BYTES))).toBe(true);
    expect(read.text.length).toBe(LENIENT_HEAD_BYTES + LENIENT_TAIL_BYTES + LENIENT_TRUNCATION_MARKER.length);
  });

  test("a directory is a configuration error, not a size problem: it throws", () => {
    mkdirSync(join(root, "memory", "dir.md"), { recursive: true });
    expect(() => readLenientText(root, "dir.md")).toThrow(/not a file/);
  });
});

describe("readLenientLineWindow", () => {
  test("missing and empty files", () => {
    expect(readLenientLineWindow(root, "missing.md", { startLine: 1 })).toEqual({
      lines: [],
      totalLines: 0,
      truncated: false,
      missing: true,
      oversize: false,
      scanCapped: false,
    });
    writeMemory("empty.md", "");
    expect(readLenientLineWindow(root, "empty.md", { startLine: 1 })).toEqual({
      lines: [""],
      totalLines: 1,
      truncated: false,
      missing: false,
      oversize: false,
      scanCapped: false,
    });
  });

  test("1-based offsets, maxLines cap and the trailing-newline line count", () => {
    writeMemory("lines.md", "one\ntwo\nthree\n");
    // split("\n") on a trailing newline yields a final empty line: 4 lines.
    const window = readLenientLineWindow(root, "lines.md", { startLine: 2, maxLines: 1 });
    expect(window.lines).toEqual(["two"]);
    expect(window.totalLines).toBe(4);
    expect(window.truncated).toBe(true);
    const tail = readLenientLineWindow(root, "lines.md", { startLine: 3 });
    expect(tail.lines).toEqual(["three", ""]);
    expect(tail.truncated).toBe(false);
    const beyond = readLenientLineWindow(root, "lines.md", { startLine: 9 });
    expect(beyond.lines).toEqual([]);
    expect(beyond.truncated).toBe(false);
  });

  test("a file without a trailing newline keeps its last line", () => {
    writeMemory("no-eol.md", "a\nb");
    const window = readLenientLineWindow(root, "no-eol.md", { startLine: 1, maxLines: 10 });
    expect(window.lines).toEqual(["a", "b"]);
    expect(window.totalLines).toBe(2);
    expect(window.truncated).toBe(false);
  });

  test("the byte scan cap stops the scan and reports scanCapped", () => {
    writeMemory("capped.md", "aaa\nbbb\nccc\n");
    const window = readLenientLineWindow(root, "capped.md", { startLine: 1, scanLimitBytes: 4 });
    expect(window.scanCapped).toBe(true);
    expect(window.truncated).toBe(true);
    expect(window.lines[0]).toBe("aaa");
    expect(window.totalLines).toBeLessThan(4);
    // The exported default is the 8 MiB budget, not a tiny per-call value.
    expect(LENIENT_SCAN_BYTES).toBe(8 * 1024 * 1024);
  });

  test("a multi-byte character straddling the 64 KiB chunk boundary decodes exactly", () => {
    const chunk = 64 * 1024;
    writeMemory("straddle.md", "a".repeat(chunk - 1) + "€" + "\ntail");
    const first = readLenientLineWindow(root, "straddle.md", { startLine: 1, maxLines: 1 });
    expect(first.lines).toEqual(["a".repeat(chunk - 1) + "€"]);
    expect(first.totalLines).toBe(2);
    const second = readLenientLineWindow(root, "straddle.md", { startLine: 2, maxLines: 1 });
    expect(second.lines).toEqual(["tail"]);
    expect(second.truncated).toBe(false);
  });

  test("a >1 MiB file serves a deep line window without materializing the file", () => {
    // Pad each line so 40k lines comfortably exceed the strict 1 MiB limit.
    const line = (i: number): string => `line-${String(i)}`.padEnd(40, " ");
    writeMemory("huge.md", Array.from({ length: 40_000 }, (_, i) => line(i)).join("\n"));
    expect(lenientFileStat(root, "huge.md").oversize).toBe(true);
    const deep = readLenientLineWindow(root, "huge.md", { startLine: 39_999, maxLines: 5 });
    expect(deep.lines[0]).toBe(line(39_998));
    expect(deep.lines).toHaveLength(2);
    expect(deep.oversize).toBe(true);
    expect(deep.truncated).toBe(false);
    const head = readLenientLineWindow(root, "huge.md", { startLine: 1, maxLines: 2 });
    expect(head.lines).toEqual([line(0), line(1)]);
    expect(head.truncated).toBe(true);
    expect(head.totalLines).toBe(40_000);
  });

  test("the default 8 MiB scan budget caps a huge file's line window", () => {
    // 9 MiB of 9-byte lines: the window completes immediately (maxLines 1) but
    // the line count scan must still stop at LENIENT_SCAN_BYTES instead of
    // reading the whole file.
    writeMemory("nine-mib.md", "abcdefgh\n".repeat(1_000_000));
    expect(lenientFileStat(root, "nine-mib.md").bytes).toBeGreaterThan(LENIENT_SCAN_BYTES);
    const window = readLenientLineWindow(root, "nine-mib.md", { startLine: 1, maxLines: 1 });
    expect(window.lines).toEqual(["abcdefgh"]);
    expect(window.scanCapped).toBe(true);
    expect(window.truncated).toBe(true);
    expect(window.oversize).toBe(true);
    expect(window.totalLines).toBeGreaterThan(0);
  });

  test("a directory throws instead of being treated as an empty file", () => {
    mkdirSync(join(root, "memory", "dir.md"), { recursive: true });
    expect(() => readLenientLineWindow(root, "dir.md", { startLine: 1 })).toThrow(/not a file/);
  });
});
