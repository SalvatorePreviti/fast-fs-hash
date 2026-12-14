import type { WatchBatch, WatchEvent } from "fast-fs-hash";

/** The backends that read their events on the loop thread, between JS's calls, so see no write half done. */
export const LOOP_BACKENDS: readonly string[] = ["kqueue", "inotify"];

/** `batches` with what load splits across them folded: an update after the path's create or update in an earlier batch
 *  merges into that event (a file seen empty, then written); a create and a later batch's delete undoing it both go.
 *  Anything else stays, two events of one path in one batch included when no earlier batch holds that path. */
export function foldLoadSplits(batches: WatchBatch[]): WatchBatch[] {
  const kept: (WatchEvent | null)[][] = batches.map((b) => [...b.events]);
  const last = new Map<string, [number, number]>(); // a path's latest create or update, from a batch before this one
  const added: [string, [number, number]][] = []; // this batch's, moved to `last` at its end
  batches.forEach((b, bi) => {
    const folded = new Set<string>(); // paths this batch already folded: a second event of one path stays
    b.events.forEach((e, ei) => {
      const key = `${e.path}${e.isDir ? "/" : ""}`;
      const at = folded.has(key) ? undefined : last.get(key);
      const earlier = at && kept[at[0]]![at[1]]!;
      folded.add(key);
      if (at && earlier && e.type === "update") {
        kept[at[0]]![at[1]] = { ...e, type: earlier.type };
        kept[bi]![ei] = null;
        return;
      }
      if (at && earlier && e.type === "delete" && earlier.type === "create") {
        kept[at[0]]![at[1]] = null;
        kept[bi]![ei] = null;
        last.delete(key);
        return;
      }
      last.delete(key);
      if (e.type !== "delete") {
        added.push([key, [bi, ei]]);
      }
    });
    for (const [key, at] of added.splice(0)) {
      last.set(key, at);
    }
  });
  return batches.map((b, bi) => {
    const events = kept[bi]!.filter((e) => e !== null);
    return { ...b, events, paths: events.map((e) => e.path) };
  });
}
