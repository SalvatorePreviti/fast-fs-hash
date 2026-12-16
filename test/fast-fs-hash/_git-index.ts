import { readFileSync, writeFileSync } from "node:fs";

/** Puts an extension of two bytes before the checksum (git does not check it) of the SHA-1 index at `path`: git skips
 *  an unknown one whose signature starts with a capital, and refuses the index for another. */
export function addIndexExtension(path: string, signature: string): void {
  const index = readFileSync(path);
  const extension = Buffer.from(`${signature}\0\0\0\x02ab`);
  writeFileSync(path, Buffer.concat([index.subarray(0, -20), extension, index.subarray(-20)]));
}
