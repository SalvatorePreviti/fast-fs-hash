/**
 * `writeFileAtomic`: a temp file beside the target, renamed over it — so a reader sees the old bytes or
 * the new ones, and a failure leaves neither a partial file nor a temp one.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  WRITE_FILE_FAILED,
  WRITE_FILE_UNCHANGED,
  WRITE_FILE_WRITTEN,
  writeFileAtomic,
  writeFileAtomicIfChanged,
} from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot(import.meta.dirname, "write-file-atomic");

beforeAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("writeFileAtomic", () => {
  test("writes, overwrites, and leaves no temp file behind", async () => {
    const file = path.join(ROOT, "basic.txt");
    await writeFileAtomic(file, "first");
    expect(readFileSync(file, "utf8")).toBe("first");

    // Shorter than what is there: a plain write would leave the old tail behind.
    await writeFileAtomic(file, "2nd");
    expect(readFileSync(file, "utf8")).toBe("2nd");
    expect(readdirSync(ROOT).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("creates missing parent directories", async () => {
    const file = path.join(ROOT, "a/b/c/deep.json");
    await writeFileAtomic(file, '{"ok":true}');
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ok: true });
  });

  test("takes bytes as well as text, verbatim", async () => {
    const file = path.join(ROOT, "bytes.bin");
    const bytes = new Uint8Array([0, 1, 254, 255, 0]);
    await writeFileAtomic(file, bytes);
    expect(new Uint8Array(readFileSync(file))).toEqual(bytes);
  });

  test("concurrent writers all leave a complete file, never a mixture", async () => {
    const file = path.join(ROOT, "concurrent.txt");
    const values = Array.from({ length: 16 }, (_, i) => "x".repeat(i + 1));
    await Promise.all(values.map((v) => writeFileAtomic(file, v)));
    // Whichever renamed last won; every candidate is a value some writer passed, not a splice of two.
    expect(values).toContain(readFileSync(file, "utf8"));
    expect(readdirSync(ROOT).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("reports a failure as a value, since a caller decides how to survive one", async () => {
    // A file where a directory would have to be: the temp file's parent cannot be created.
    const blocker = path.join(ROOT, "blocker");
    writeFileSync(blocker, "not a directory");
    const target = path.join(blocker, "child.txt");
    await expect(writeFileAtomic(target, "nope")).resolves.toBe(WRITE_FILE_FAILED);
    expect(existsSync(target)).toBe(false);
  });

  test("ifChanged leaves an identical file — and its mtime — alone", async () => {
    const file = path.join(ROOT, "gate.json");
    expect(await writeFileAtomicIfChanged(file, "{}")).toBe(WRITE_FILE_WRITTEN);
    const before = statSync(file).mtimeMs;

    expect(await writeFileAtomicIfChanged(file, "{}")).toBe(WRITE_FILE_UNCHANGED);
    // The mtime is the point: a watcher, a test runner and a reader's reload gate all key on it.
    expect(statSync(file).mtimeMs).toBe(before);

    expect(await writeFileAtomicIfChanged(file, '{"a":1}')).toBe(WRITE_FILE_WRITTEN);
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
  });

  test("ifChanged compares bytes, not length", async () => {
    const file = path.join(ROOT, "same-length.txt");
    await writeFileAtomicIfChanged(file, "aaaa");
    expect(await writeFileAtomicIfChanged(file, "aaab")).toBe(WRITE_FILE_WRITTEN);
    expect(readFileSync(file, "utf8")).toBe("aaab");
  });
});
