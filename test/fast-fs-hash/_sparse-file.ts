import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { constants, deflateRawSync } from "node:zlib";

/** Whether files here may be as long as {@link HUGE}, and take no room on the disk. */
export const hasHugeFiles = process.platform === "darwin";

/** No memory holds as much: an allocation of it fails at once. */
export const HUGE = 2 ** 52;

/** Writes `path` as `head`, NULs, then `tail`, `size` bytes in all, the NULs taking no room where the system can. */
export function writeSparse(path: string, size: number, head = "", tail = ""): void {
  const fd = openSync(path, "w");
  try {
    ftruncateSync(fd, size);
    writeSync(fd, head, 0);
    writeSync(fd, tail, size - tail.length);
  } finally {
    closeSync(fd);
  }
}

/** Writes `line`, `nuls` NULs and a line end at `at` of `path`, its size until then; the size after. */
export function appendSparse(path: string, at: number, line: string, nuls: number): number {
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, line, at);
    const end = at + line.length + nuls;
    writeSync(fd, "\n", end);
    return end + 1;
  } finally {
    closeSync(fd);
  }
}

const MiB = 2 ** 20;

/** Writes the loose blob of `head` then `mib` MiB of NULs, its zlib stream made by hand so no test deflates gigabytes;
 *  its id. */
export function zeroBlob(dir: string, head: string, mib: number): string {
  const start = Buffer.concat([Buffer.from(`blob ${head.length + mib * MiB}\0`), Buffer.from(head, "latin1")]);
  const zero = Buffer.alloc(MiB);
  const sha = createHash("sha1").update(start);
  for (let i = 0; i < mib; ++i) {
    sha.update(zero);
  }
  const id = sha.digest("hex");
  const flush = { finishFlush: constants.Z_FULL_FLUSH };
  let a = 1;
  let b = 0;
  for (const byte of start) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  b = Number((BigInt(b) + BigInt(a) * BigInt(mib) * BigInt(MiB)) % 65521n); // a NUL adds a to b, and nothing to a
  const end = Buffer.alloc(6); // an empty last block, then the Adler-32 sum
  end[0] = 3;
  end.writeUInt32BE(((b << 16) | a) >>> 0, 2);
  const one = deflateRawSync(zero, flush);
  const folder = `${dir}/.git/objects/${id.slice(0, 2)}`;
  mkdirSync(folder, { recursive: true });
  const body = [Buffer.from([0x78, 1]), deflateRawSync(start, flush), ...Array<Buffer>(mib).fill(one), end];
  writeFileSync(`${folder}/${id.slice(2)}`, Buffer.concat(body));
  return id;
}
