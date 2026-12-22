/** The index of a copied repository. */

import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstatSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";

/** Tells the index of `to`, a copy of the repository `from`, that the files are its own: what it holds of the times,
 *  the device and the inode of a file of `from` becomes that of the copy, and a stat git would not trust there stays
 *  one it does not trust. */
export function ownIndex(from: string, to: string): void {
  const path = `${to}/.git/index`;
  const index = readFileSync(path);
  const oidBytes = /objectformat = sha256/i.test(readFileSync(`${to}/.git/config`, "utf8")) ? 32 : 20;
  const version = index.readUInt32BE(4);
  let name = Buffer.alloc(0);
  let at = 12;
  for (let count = index.readUInt32BE(8); count > 0; --count) {
    const start = at;
    at += 40 + oidBytes;
    at += (index.readUInt16BE(at) & 0x4000) === 0 ? 2 : 4;
    let shared = 0;
    if (version === 4) {
      // How much of the name before is not in this one, seven bits a byte
      let byte = index[at++]!;
      let cut = byte & 127;
      while (byte & 128) {
        byte = index[at++]!;
        cut = ((cut + 1) << 7) | (byte & 127);
      }
      shared = name.length - cut;
    }
    const end = index.indexOf(0, at);
    name = Buffer.concat([name.subarray(0, shared), index.subarray(at, end)]);
    at = version === 4 ? end + 1 : start + ((end - start + 8) & ~7);
    ownStat(index, start, statOf(from, name), statOf(to, name));
  }
  const body = index.subarray(0, -oidBytes);
  const sum = index.subarray(-oidBytes);
  if (sum.some((byte) => byte !== 0)) {
    createHash(oidBytes === 32 ? "sha256" : "sha1")
      .update(body)
      .digest()
      .copy(sum);
  }
  const { atimeMs, mtimeMs } = statSync(path);
  writeFileSync(path, index);
  utimesSync(path, atimeMs / 1000, mtimeMs / 1000); // which files are as new as the index is told by its time
}

function statOf(dir: string, name: Buffer): BigIntStats | undefined {
  try {
    return lstatSync(Buffer.concat([Buffer.from(`${dir}/`), name]), { bigint: true, throwIfNoEntry: false });
  } catch (e) {
    if (e instanceof Error && "code" in e && (e.code === "ENOTDIR" || e.code === "ENAMETOOLONG")) {
      return undefined; // a file where the index has a folder, or a name of the index alone
    }
    throw e;
  }
}

/** git for Windows takes the time a file was made for its ctime. */
const changedAt = (stat: BigIntStats): bigint => (process.platform === "win32" ? stat.birthtimeNs : stat.ctimeNs);

const SECOND = 1_000_000_000n;

function ownStat(index: Buffer, at: number, from: BigIntStats | undefined, to: BigIntStats | undefined): void {
  if (from === undefined || to === undefined) {
    return;
  }
  const own = (offset: number, was: bigint, is: bigint) => {
    if (index.readUInt32BE(at + offset) === Number(BigInt.asUintN(32, was))) {
      index.writeUInt32BE(Number(BigInt.asUintN(32, is)), at + offset);
    }
  };
  own(0, changedAt(from) / SECOND, changedAt(to) / SECOND);
  own(4, changedAt(from) % SECOND, changedAt(to) % SECOND);
  own(8, from.mtimeNs / SECOND, to.mtimeNs / SECOND); // a copy's may be some nanoseconds off
  own(12, from.mtimeNs % SECOND, to.mtimeNs % SECOND);
  own(16, from.dev, to.dev);
  own(20, from.ino, to.ino);
}
