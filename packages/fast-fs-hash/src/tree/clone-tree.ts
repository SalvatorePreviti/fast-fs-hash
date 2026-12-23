/**
 * A folder copied with all it holds.
 *
 * @module
 * @internal
 */

import { binding } from "../core/init-native";
import type { CloneTreeOptions, CloneTreeResult } from "../core/public-types";
import { countGlobs } from "./count-files";
import { pruneDirs } from "./prune-files";

// Bound once: no property lookup on `binding` at each call.
const { cloneTree: nativeCloneTree, cloneTreeSync: nativeCloneTreeSync } = binding;

/**
 * Copy a file, a symbolic link or a folder with all it holds to `to`, which must not exist yet.
 *
 * - Kept: the bytes and holes, permissions, access and modification times, symbolic links (as links, with their exact
 *   text), hard links between names of the tree; on macOS also extended attributes, access control lists and the hidden
 *   flag; on Linux the `user.*` attributes and POSIX access control lists.
 * - Not kept: the owner (the copy is the caller's), so nor the set-user-id and set-group-id bits of a file; on macOS
 *   the locked flags, and list entries the source inherited (the copy inherits its own); on Linux file capabilities.
 * - No link is followed, `from` itself included: its target is neither read nor changed.
 * - `to` appears at once, complete. Missing parent folders of `to` are made.
 * - Sockets, pipes and devices are left out and listed in the result.
 * - A mounted file system inside `from` is copied too.
 *
 * On any failure the promise rejects with an error as node's `fs` gives them (`code`, `path` what failed, `dest`),
 * and nothing is left at `to`: `EEXIST` when `to` exists, a dangling link included, which is left as it is; `EINVAL`
 * when `to` is inside `from`, or `from` is a socket, pipe or device; `EBUSY` when a file or folder of `from` was
 * changed during its copy, though not for a file rewritten in place while one call clones its folder (below), nor with
 * `live`; `EACCES`
 * on anything in `from` that cannot be read, or a folder of `to` that cannot be written. A path with a NUL, or an empty
 * one, throws a TypeError.
 *
 * The copy is made beside `to` as `.fsh-<16 hex digits>.tmp`, then renamed; a process killed meanwhile leaves it there.
 *
 * On APFS a folder is cloned in one system call, many times faster than `cp`. `exclude`, `copyOnWrite: false`, and a
 * folder holding a socket, a pipe, a mount, a locked entry or an access control list, or going into one whose list is
 * inherited, take the slower copy, entry by entry on several threads.
 *
 * @example
 * ```ts
 * const { skipped } = await cloneTree("project", "backup/project", { exclude: "node_modules" });
 * ```
 *
 * @param from What to copy. Resolved to an absolute path.
 * @param to The copy's path. Resolved to an absolute path.
 * @param options Names left out, whether the copy may share disk blocks, and whether the source may change meanwhile.
 */
export function cloneTree(from: string, to: string, options?: CloneTreeOptions): Promise<CloneTreeResult> {
  return nativeCloneTree(
    pruneDirs(from),
    pruneDirs(to),
    countGlobs(options?.exclude),
    options?.copyOnWrite,
    options?.live,
  );
}

/**
 * Synchronous variant of {@link cloneTree}: blocks the JS thread until the copy is done, and throws its errors.
 * @param from What to copy. Resolved to an absolute path.
 * @param to The copy's path. Resolved to an absolute path.
 * @param options Names left out, whether the copy may share disk blocks, and whether the source may change meanwhile.
 */
export function cloneTreeSync(from: string, to: string, options?: CloneTreeOptions): CloneTreeResult {
  return nativeCloneTreeSync(
    pruneDirs(from),
    pruneDirs(to),
    countGlobs(options?.exclude),
    options?.copyOnWrite,
    options?.live,
  );
}
