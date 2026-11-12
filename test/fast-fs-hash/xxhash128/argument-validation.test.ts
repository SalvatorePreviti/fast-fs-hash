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
