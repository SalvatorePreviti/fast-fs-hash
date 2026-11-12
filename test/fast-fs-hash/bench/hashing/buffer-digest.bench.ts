/**
 *
 * Tests digestBuffer, digestBufferTo, digestBufferRange, digestBufferRangeTo
 * across multiple input sizes.
 *
 * Run with: npx vitest bench test/bench/hashing/buffer-digest.bench.ts
 */

import * as native from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { getBenchOptions } from "../_bench-options";

const benchOptions = getBenchOptions({ time: 100, warmupTime: 50, warmupIterations: 3 });

const SMALL_BUF = Buffer.from("hello world xxhash128 benchmark");
const MEDIUM_BUF = Buffer.alloc(4096);
const LARGE_BUF = Buffer.alloc(256 * 1024);

for (let i = 0; i < MEDIUM_BUF.length; i++) {
  MEDIUM_BUF[i] = (i * 31 + 17) & 0xff;
}
for (let i = 0; i < LARGE_BUF.length; i++) {
  LARGE_BUF[i] = (i * 31 + 17) & 0xff;
}

const BUFFERS = [SMALL_BUF, MEDIUM_BUF, LARGE_BUF] as const;
const OUT_BUF = Buffer.alloc(16);
const OUT_BUF_32 = Buffer.alloc(32);

describe.each(BUFFERS)("digestBuffer", (buf) => {
  test(buf.length + " B", async ({ bench }) => {
    const n = native.digestBuffer;
    await bench("Native", () => {
      n(buf);
    }).run(benchOptions);
  });
});

describe.each(BUFFERS)("digestBufferTo", (buf) => {
  test(buf.length + " B", async ({ bench }) => {
    const n = native.digestBufferTo;
    await bench("Native", () => {
      n(buf, OUT_BUF);
    }).run(benchOptions);
  });
});

describe.each(BUFFERS)("digestBufferTo (with offset)", (buf) => {
  test(buf.length + " B", async ({ bench }) => {
    const n = native.digestBufferTo;
    await bench("Native", () => {
      n(buf, OUT_BUF_32, 8);
    }).run(benchOptions);
  });
});

describe("digestBufferRange", () => {
  test("16 B slice of 4 KB (offset 100)", async ({ bench }) => {
    const n = native.digestBufferRange;
    await bench("Native", () => {
      n(MEDIUM_BUF, 100, 16);
    }).run(benchOptions);
  });
  test("2 KB slice of 4 KB (offset 512)", async ({ bench }) => {
    const n = native.digestBufferRange;
    await bench("Native", () => {
      n(MEDIUM_BUF, 512, 2048);
    }).run(benchOptions);
  });
});

describe("digestBufferRangeTo", () => {
  test("16 B slice of 4 KB (offset 100)", async ({ bench }) => {
    const n = native.digestBufferRangeTo;
    await bench("Native", () => {
      n(MEDIUM_BUF, 100, 16, OUT_BUF);
    }).run(benchOptions);
  });
  test("2 KB slice of 4 KB (offset 512)", async ({ bench }) => {
    const n = native.digestBufferRangeTo;
    await bench("Native", () => {
      n(MEDIUM_BUF, 512, 2048, OUT_BUF);
    }).run(benchOptions);
  });
});

describe("digestBufferRangeTo (with offset)", () => {
  test("16 B slice of 4 KB (offset 100), out offset 8", async ({ bench }) => {
    const n = native.digestBufferRangeTo;
    await bench("Native", () => {
      n(MEDIUM_BUF, 100, 16, OUT_BUF_32, 8);
    }).run(benchOptions);
  });
});
