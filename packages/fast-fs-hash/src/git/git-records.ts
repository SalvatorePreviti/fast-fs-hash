/**
 * The records of a native answer's bytes.
 *
 * @module
 */

import { constants } from "node:buffer";

/** The records of `bytes`, each of which `end` (one ASCII character) ends; what follows the last end is none. Decoded
 *  `most` bytes at a time, cut where a record ends: the refs of a large repository are more than one string holds. */
export function recordsOf(
  bytes: Buffer,
  end: "\n" | "\0",
  encoding: "latin1" | "utf8",
  most: number = constants.MAX_STRING_LENGTH,
): string[] {
  const records: string[] = [];
  for (let at = 0; at < bytes.length;) {
    let stop = bytes.length - at > most ? bytes.lastIndexOf(end, at + most - 1) + 1 : bytes.length;
    if (stop <= at) {
      stop = bytes.indexOf(end, at) + 1 || bytes.length; // one record longer than `most`
    }
    const part = bytes.toString(encoding, at, stop).split(end);
    part.pop();
    for (const record of part) {
      records.push(record);
    }
    at = stop;
  }
  return records;
}
