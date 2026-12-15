import { runInNewContext } from "node:vm";

import { hashesToHexArray, hashToHex } from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

describe("hashToHex", () => {
  it("converts 16 zero bytes to 32 hex zeros", () => {
    const hash = new Uint8Array(16);
    expect(hashToHex(hash)).toBe("00000000000000000000000000000000");
  });

  it("converts known bytes to expected hex", () => {
    const hash = new Uint8Array([
      0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10,
    ]);
    expect(hashToHex(hash)).toBe("0123456789abcdeffedcba9876543210");
  });

  it("converts all 0xff bytes", () => {
    const hash = new Uint8Array(16).fill(0xff);
    expect(hashToHex(hash)).toBe("ffffffffffffffffffffffffffffffff");
  });

  it("matches Buffer.toString('hex') for random data", () => {
    const hash = Buffer.from([
      0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    ]);
    expect(hashToHex(hash)).toBe(hash.toString("hex"));
  });

  it("supports offset parameter", () => {
    const buf = new Uint8Array(20).fill(0);
    buf.set([0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0x9a, 0xbc, 0xde, 0xf0, 0x11, 0x22, 0x33, 0x44], 4);
    expect(hashToHex(buf, 4)).toBe("abcdef01234567899abcdef011223344");
  });

  it("returns lowercase hex", () => {
    const hash = new Uint8Array([
      0xab, 0xcd, 0xef, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    const hex = hashToHex(hash);
    expect(hex).toBe(hex.toLowerCase());
    expect(hex.startsWith("abcdef")).toBe(true);
  });

  it("returns empty string on invalid offset or input", () => {
    const hash = new Uint8Array(16);
    expect(hashToHex(hash, 1)).toBe("");
    expect(hashToHex(hash, -1)).toBe("");
    expect(hashToHex(null as unknown as Uint8Array)).toBe("");
    expect(hashToHex(undefined as unknown as Uint8Array)).toBe("");
  });

  // Regression: the old `offset + 16 > hash.length` guard was false for a NaN
  // length/offset, so these fell through and returned 32 zeros — a well-formed
  // digest, indistinguishable from a real all-zero hash (what throwOnError:false
  // yields for an unreadable file).
  it("returns empty string, not a zeroed digest, for a non-buffer or non-integer offset", () => {
    const zeroDigest = "0".repeat(32);
    for (const bad of [
      123,
      {},
      true,
      "str",
      [],
      new DataView(new ArrayBuffer(16)),
      new Uint32Array(16),
      new Int8Array(16).fill(-1),
      runInNewContext("new Int8Array(16).fill(-1)"), // another realm's
    ]) {
      expect(hashToHex(bad as unknown as Uint8Array)).toBe("");
    }
    const hash = new Uint8Array(32);
    for (const off of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32]) {
      expect(hashToHex(hash, off)).toBe("");
    }
    // The guard must still let a genuine all-zero digest through.
    expect(hashToHex(new Uint8Array(16))).toBe(zeroDigest);
    expect(hashToHex(hash, 16)).toBe(zeroDigest);
  });
});

describe("hashesToHexArray", () => {
  it("returns empty array on invalid length", () => {
    expect(hashesToHexArray(new Uint8Array(1))).toEqual([]);
    expect(hashesToHexArray(new Uint8Array(17))).toEqual([]);
    expect(hashesToHexArray(null as unknown as Uint8Array)).toEqual([]);
    expect(hashesToHexArray(undefined as unknown as Uint8Array)).toEqual([]);
  });

  it("returns empty array for empty input", () => {
    expect(hashesToHexArray(new Uint8Array(0))).toEqual([]);
  });

  // Same NaN-length hazard as hashToHex: a non-buffer must not yield zeroed digests.
  it("returns empty array for a non-buffer", () => {
    for (const bad of [
      123,
      {},
      true,
      "str",
      { length: 32 },
      new Uint32Array(16),
      new Float64Array(4),
      new Int8Array(16).fill(-1),
      runInNewContext("new Int8Array(16).fill(-1)"), // another realm's
    ]) {
      expect(hashesToHexArray(bad as unknown as Uint8Array)).toEqual([]);
    }
  });
});

it.each(["Uint8Array", "Uint8ClampedArray"])("hashToHex and hashesToHexArray read another realm's %s", (type) => {
  const bytes = runInNewContext(`${type}.from({ length: 32 }, (_, i) => i + 1)`);
  expect(hashToHex(bytes, 16)).toBe("1112131415161718191a1b1c1d1e1f20");
  expect(hashesToHexArray(bytes)).toEqual(["0102030405060708090a0b0c0d0e0f10", "1112131415161718191a1b1c1d1e1f20"]);
});
