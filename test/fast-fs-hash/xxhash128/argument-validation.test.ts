/**
 * Argument validation at the native boundary.
 *
 * The addon builds with NAPI_DISABLE_CPP_EXCEPTIONS, so a failed conversion only
 * sets a *pending* exception and returns a default — execution continues. Without
 * an explicit guard that produced three distinct failures, all covered here:
 *  - a wrong-typed value hashed as the empty string, so every bad input collided;
 *  - a DataView (an ArrayBufferView, but not a TypedArray) hashed as empty;
 *  - an async entry point queued work and returned a promise V8 then discarded,
 *    leaving an unobserved rejection that terminates the process.
 */

import { Buffer } from "node:buffer";

import {
  digestBuffer,
  digestBufferRange,
  digestBufferTo,
  digestFile,
  digestFileTo,
  digestString,
  digestStringTo,
  filesEqual,
  filesEqualSync,
  lz4CompressBlock,
  lz4CompressBlockTo,
  lz4DecompressAndWrite,
  lz4ReadAndCompress,
  XxHash128Stream,
} from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

const NOT_A_STRING = [123, null, undefined, {}, [], true, Buffer.alloc(4)];
const NOT_A_TYPEDARRAY = [123, null, undefined, {}, "str", true];

const out = (): Buffer => Buffer.alloc(16);

describe("native argument validation", () => {
  it("rejects non-string input instead of hashing the empty string", () => {
    const empty = Buffer.from(digestString("")).toString("hex");
    for (const v of NOT_A_STRING) {
      expect(() => digestString(v as unknown as string)).toThrow(TypeError);
      expect(() => digestStringTo(v as unknown as string, out())).toThrow(TypeError);
    }
    // The regression: every one of the above used to return exactly this.
    expect(empty).toBe(Buffer.from(digestString("")).toString("hex"));
  });

  it("rejects non-TypedArray input, including a DataView", () => {
    const data = Buffer.from("hello world");
    const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.length);
    const expected = Buffer.from(digestBuffer(new Uint8Array(ab))).toString("hex");

    // A DataView is an ArrayBufferView but not a TypedArray — it read as empty.
    expect(() => digestBuffer(new DataView(ab) as unknown as Uint8Array)).toThrow(TypeError);
    expect(Buffer.from(digestBuffer(data)).toString("hex")).toBe(expected);

    for (const v of NOT_A_TYPEDARRAY) {
      expect(() => digestBuffer(v as unknown as Uint8Array)).toThrow(TypeError);
      expect(() => digestBufferTo(v as unknown as Uint8Array, out())).toThrow(TypeError);
      expect(() => digestBufferRange(v as unknown as Uint8Array, 0, 1)).toThrow(TypeError);
      expect(() => lz4CompressBlock(v as unknown as Uint8Array)).toThrow(TypeError);
      expect(() => lz4CompressBlockTo(v as unknown as Uint8Array, out())).toThrow(TypeError);
    }
  });

  it("rejects a TypedArray whose elements are wider than a byte, as input and as output", () => {
    const wide = [new Uint32Array([1, 2, 3, 4]), new Float32Array(4), new Uint16Array(8), new Float64Array(2)];
    const s = new XxHash128Stream();
    for (const v of wide) {
      const bytes = v as unknown as Uint8Array;
      expect(() => digestBuffer(bytes)).toThrow(TypeError);
      expect(() => digestBufferRange(bytes, 0, 1)).toThrow(TypeError);
      expect(() => s.addBuffer(bytes)).toThrow(TypeError);
      expect(() => lz4CompressBlock(bytes)).toThrow(TypeError);
      expect(() => digestBufferTo(Buffer.from("x"), bytes as Buffer)).toThrow(TypeError);
      expect(() => s.digestTo(bytes as Buffer)).toThrow(TypeError);
    }
    expect(Buffer.from(digestBuffer(new Int8Array([1, 2]) as unknown as Uint8Array))).toEqual(
      Buffer.from(digestBuffer(Buffer.from([1, 2]))),
    );
  });

  it("rejects an offset or length that is not an integer inside the buffer, instead of wrapping it", () => {
    const buf = Buffer.alloc(10, 1);
    const s = new XxHash128Stream();
    const bad: [string, () => unknown, ErrorConstructor][] = [
      ["range offset past 2^32", () => digestBufferRange(buf, 2 ** 32 + 1, 2), RangeError],
      ["range length past the buffer", () => digestBufferRange(buf, 0, 11), RangeError],
      ["range negative offset", () => digestBufferRange(buf, -1, 2), RangeError],
      ["range fractional length", () => digestBufferRange(buf, 0, 1.5), RangeError],
      ["outOffset past 2^32", () => digestBufferTo(buf, out(), 2 ** 32), RangeError],
      ["outOffset fractional", () => digestBufferTo(buf, Buffer.alloc(32), 1.9), RangeError],
      ["outOffset a string", () => digestBufferTo(buf, Buffer.alloc(32), "8" as unknown as number), TypeError],
      ["stream range past 2^32", () => s.addBufferRange(buf, 2 ** 32), RangeError],
      ["stream digestTo outOffset NaN", () => s.digestTo(Buffer.alloc(32), Number.NaN), RangeError],
      ["lz4 offset past 2^32", () => lz4CompressBlock(buf, 2 ** 32 + 1), RangeError],
    ];
    const thrown = bad.map(([name, call, type]) => {
      try {
        call();
        return `${name}: no throw`;
      } catch (e) {
        return e instanceof type ? `${name}: ${type.name}` : `${name}: ${(e as Error).name}`;
      }
    });
    expect(thrown).toEqual(bad.map(([name, , type]) => `${name}: ${type.name}`));
  });

  it("rejects a bad output buffer", () => {
    for (const v of NOT_A_TYPEDARRAY) {
      expect(() => digestBufferTo(Buffer.from("x"), v as unknown as Buffer)).toThrow(TypeError);
      expect(() => digestStringTo("x", v as unknown as Buffer)).toThrow(TypeError);
    }
  });

  it("throws from async entry points without leaving an unobserved rejection", async () => {
    // These reject synchronously (a pending exception on the JS thread), so no
    // promise is created and nothing can go unhandled. An unhandled rejection here
    // would terminate the process rather than fail this test, so a pass is the
    // whole assertion — plus the explicit listener below.
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const v of NOT_A_STRING) {
        expect(() => digestFile(v as unknown as string)).toThrow(TypeError);
        expect(() => digestFileTo(v as unknown as string, out())).toThrow(TypeError);
        expect(() => filesEqual(v as unknown as string, "b")).toThrow(TypeError);
        expect(() => filesEqualSync(v as unknown as string, "b")).toThrow(TypeError);
        expect(() => filesEqualSync("a", v as unknown as string)).toThrow(
          new TypeError("filesEqual: pathB must be a string"),
        );
        expect(() => lz4ReadAndCompress(v as unknown as string)).toThrow(TypeError);
      }
      expect(() => lz4DecompressAndWrite(123 as unknown as Uint8Array, 1, "p")).toThrow(TypeError);
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects bad stream inputs", () => {
    const s = new XxHash128Stream();
    for (const v of NOT_A_STRING) {
      expect(() => s.addString(v as unknown as string)).toThrow(TypeError);
    }
    for (const v of NOT_A_TYPEDARRAY) {
      expect(() => s.addBuffer(v as unknown as Uint8Array)).toThrow(TypeError);
    }
    // Still usable: a rejected argument must not corrupt the stream state.
    s.addString("abc");
    expect(Buffer.from(s.digest()).toString("hex")).toBe(Buffer.from(digestString("abc")).toString("hex"));
  });
});
