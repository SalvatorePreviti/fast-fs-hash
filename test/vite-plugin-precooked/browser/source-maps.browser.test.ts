/**
 * Browser source-map fidelity (Phase 3b): an error thrown inside the precooked
 * bundle carries a raw frame pointing at the served `.precook.mjs` artifact
 * (browsers don't remap `error.stack` — only devtools display does). Proving
 * source maps work end-to-end means: fetch the served artifact + its map and
 * map that real error position back to the original date-fns source.
 */
import type { EncodedSourceMap } from "@jridgewell/trace-mapping";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { format } from "date-fns";
import { expect, test } from "vite-plus/test";

test("thrown-error position maps back to a date-fns source through the served sourcemap", async () => {
  let stack = "";
  try {
    format(new Date(Number.NaN), "yyyy");
  } catch (e) {
    stack = (e as Error).stack ?? "";
  }

  // Raw frame at the bundled artifact: <url ...precook.mjs?v=...>:line:col
  const frame = stack.match(/(https?:\/\/[^\s)]+\.precook\.mjs[^\s):]*):(\d+):(\d+)/);
  expect(frame, `no precook frame in stack:\n${stack}`).not.toBeNull();
  const [, artifactUrl, lineText, colText] = frame ?? [];

  // The served artifact advertises its map; the browser can fetch both.
  const code = await (await fetch(artifactUrl as string)).text();
  const mapDirective = code.match(/\/\/# sourceMappingURL=(\S+)/);
  expect(mapDirective, "artifact has no sourceMappingURL directive").not.toBeNull();
  const mapUrl = new URL((mapDirective ?? [])[1] as string, artifactUrl as string).href;
  // `Response.json()` is `unknown` — the test project has no DOM lib, so `fetch`
  // is typed by @types/node.
  const map = (await (await fetch(mapUrl)).json()) as EncodedSourceMap;

  // Self-contained (sourcesContent embedded) so vite doesn't chase files off disk.
  expect(Array.isArray(map.sourcesContent) && map.sourcesContent.length > 0).toBe(true);

  // V8 stack columns are 1-based; trace-mapping wants 0-based.
  const mapped = originalPositionFor(new TraceMap(map), {
    line: Number(lineText),
    column: Number(colText) - 1,
  });
  expect(mapped.source, `mapped to ${JSON.stringify(mapped)}`).toMatch(/date-fns/);
});
