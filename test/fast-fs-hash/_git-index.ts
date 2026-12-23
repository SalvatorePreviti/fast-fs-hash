import { readFileSync, writeFileSync } from "node:fs";

/** Writes `size` as the one the SHA-1 index of version 2 at `path` records for its first entry (the checksum left as it
 *  is: git does not check it). */
export function setFirstIndexedSize(path: string, size: number): void {
  const index = readFileSync(path);
  index.writeUInt32BE(size, 12 + 36);
  writeFileSync(path, index);
}

/** Puts the entry `name`, marked skip-worktree, in `stage` of a conflict, in the index of version 3 at `path` (git does
 *  not check the checksum): git marks none of a conflict itself. */
export function setIndexedStage(path: string, name: string, stage: number): void {
  const index = readFileSync(path);
  const flags = index.indexOf(`${name}\0`) - 4; // then two bytes of extended flags
  index.writeUInt16BE((index.readUInt16BE(flags) & ~0x3000) | (stage << 12), flags);
  writeFileSync(path, index);
}

/** Puts the extension `data` before the checksum (git does not check it) of the SHA-1 index at `path`: git skips
 *  an unknown one whose signature starts with a capital, and refuses the index for another. */
export function addIndexExtension(path: string, signature: string, data = "ab"): void {
  const index = readFileSync(path);
  const extension = Buffer.from(`${signature}\0\0\0${String.fromCharCode(data.length)}${data}`);
  writeFileSync(path, Buffer.concat([index.subarray(0, -20), extension, index.subarray(-20)]));
}
