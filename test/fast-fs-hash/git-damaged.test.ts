import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

import { GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { addIndexExtension } from "./_git-index";

const cases = new GitCases("git-damaged");

afterAll(() => cases.clean());

/** What a GitRepositoryDamagedError for the file `path`, of the object `object` or of none, holds: its code, its
 *  fields and its message. */
function expectDamaged(error: unknown, path: string, object: string | null): void {
  if (!(error instanceof GitRepositoryDamagedError)) {
    return expect.fail(`not a GitRepositoryDamagedError: ${String(error)}`);
  }
  const damaged = error;
  expect(damaged.code).toBe("EDAMAGED");
  expect(damaged.path).toBe(path);
  expect(damaged.object).toBe(object);
  const at = object === null ? path : `${path}, object ${object}`;
  expect(damaged.message).toBe(`git repository damaged at ${at}: repair it with git (git fsck)`);
}

/** The error a sync call throws. */
function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return expect.fail("nothing was thrown");
}

/** The error an async call rejects with. */
async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return expect.fail("nothing was rejected");
}

const sha1 = (data: Buffer) => createHash("sha1").update(data).digest();

describe("GitRepositoryDamagedError", () => {
  it("is thrown, and rejected, for a loose object whose file does not inflate to an object", async () => {
    const dir = cases.repo({ a: "1\n" });
    const id = "ab".repeat(20);
    const path = `${dir}/.git/objects/ab/${id.slice(2)}`;
    cases.puts(dir, { [path]: deflateSync(Buffer.from("blob three\0abc")) }); // a size that is no number
    const repository = cases.repository(dir);
    expectDamaged(
      thrown(() => repository.readSync([id])),
      path,
      id,
    );
    expectDamaged(await rejected(repository.read([id])), path, id);
    // the sound objects of the repository are read still
    expect(repository.readSync(["HEAD:a"])?.map((object) => object?.data.toString())).toEqual(["1\n"]);
  });

  it("is thrown, and rejected, for an object a pack lists whose entry does not inflate", async () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "repack", "-adq");
    const id = cases.git(dir, "rev-parse", "HEAD:a");
    const folder = `${dir}/.git/objects/pack`;
    const name = readdirSync(folder)
      .find((each) => each.endsWith(".idx"))!
      .replace(/\.idx$/, "");
    // <id> blob <size> <size in the pack> <offset>: the entry's own header is one byte for a size below 16
    const row = cases
      .git(dir, "verify-pack", "-v", `${folder}/${name}.idx`)
      .split("\n")
      .find((line) => line.startsWith(id))!;
    const [, , , inPack, offset] = row.split(/\s+/).map(Number);
    // the stream of the entry made no zlib stream, the pack and its index otherwise whole, their checksums right
    const pack = readFileSync(`${folder}/${name}.pack`);
    pack.fill(0xff, offset! + 1, offset! + inPack!);
    const packed = Buffer.concat([pack.subarray(0, -20), sha1(pack.subarray(0, -20))]);
    const index = readFileSync(`${folder}/${name}.idx`);
    const body = Buffer.concat([index.subarray(0, -40), packed.subarray(-20)]);
    rmSync(`${folder}/${name}.pack`); // git made them read-only
    rmSync(`${folder}/${name}.idx`);
    writeFileSync(`${folder}/${name}.pack`, packed);
    writeFileSync(`${folder}/${name}.idx`, Buffer.concat([body, sha1(body)]));

    const repository = cases.repository(dir);
    const path = `${folder}/${name}.pack`;
    expectDamaged(
      thrown(() => repository.readSync([id])),
      path,
      id,
    );
    expectDamaged(await rejected(repository.read([id])), path, id);
  });

  it("is thrown, and rejected, for an index that does not parse, and not for one of another version", async () => {
    const dir = cases.repo({ a: "1\n" });
    const path = `${dir}/.git/index`;
    const sound = readFileSync(path);
    const repository = cases.repository(dir);
    expect(repository.trackedSync()?.toString()).toBe("a\0");

    writeFileSync(path, "DIRC, cut short");
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);

    // a version git writes none of (2 to 4 are known), below or above, is not damage: no answer, as git has none
    for (const version of [1, 5]) {
      const other = Buffer.from(sound);
      other.writeUInt32BE(version, 4);
      writeFileSync(path, other);
      expect(repository.trackedSync(), `version ${version}`).toBeNull();
      expect(await repository.tracked(), `version ${version}`).toBeNull();
      expect(repository.statusSync([`${dir}/a`]), `version ${version}`).toEqual(["unknown"]);
    }

    // nor is an extension of a lowercase signature, which git must not skip
    writeFileSync(path, sound);
    addIndexExtension(path, "zzzz");
    expect(repository.trackedSync()).toBeNull();
    expect(await repository.tracked()).toBeNull();
  });

  it("is thrown, and rejected, for a split index whose shared index is gone or does not parse", async () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "update-index", "--split-index");
    cases.puts(dir, { b: "2\n" });
    cases.git(dir, "add", "b");
    const named = cases.git(dir, "rev-parse", "--shared-index-path");
    expect(named).toMatch(/sharedindex\.[0-9a-f]+$/);
    const path = `${dir}/.git/${named.split("/").pop()}`;
    const repository = cases.repository(dir);
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
    const shared = readFileSync(path);

    writeFileSync(path, "not a shared index");
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);

    rmSync(path);
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);

    writeFileSync(path, shared); // put back, it is read again
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
  });

  // As root, a mode does not stop a read; on Windows a mode does not stop one either
  const modes = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!modes)("is not thrown for a file that cannot be opened now: no answer, as only git can tell", () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "update-index", "--split-index");
    cases.puts(dir, { b: "2\n" });
    cases.git(dir, "add", "b");
    const shared = `${dir}/.git/${cases.git(dir, "rev-parse", "--shared-index-path").split("/").pop()}`;
    const id = cases.git(dir, "rev-parse", "HEAD:a");
    const loose = `${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`;
    const repository = cases.repository(dir);
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
    expect(repository.readSync([id])?.map((object) => object?.data.toString())).toEqual(["1\n"]);

    chmodSync(loose, 0);
    try {
      expect(repository.readSync([id])).toEqual([undefined]);
    } finally {
      chmodSync(loose, 0o444);
    }
    chmodSync(shared, 0);
    try {
      expect(repository.trackedSync()).toBeNull();
    } finally {
      chmodSync(shared, 0o444);
    }
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
  });

  it("is not thrown for a pack of a version git does not write: no answer", () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "repack", "-adq");
    const id = cases.git(dir, "rev-parse", "HEAD:a");
    const folder = `${dir}/.git/objects/pack`;
    const pack = `${folder}/${readdirSync(folder).find((each) => each.endsWith(".pack"))!}`;
    const repository = cases.repository(dir);
    expect(repository.readSync([id])?.map((object) => object?.data.toString())).toEqual(["1\n"]);

    const bytes = readFileSync(pack);
    bytes.writeUInt32BE(4, 4); // "PACK", then the version: git writes 2 and 3
    chmodSync(pack, 0o644);
    writeFileSync(pack, bytes);
    expect(cases.repository(dir).readSync([id])).toEqual([undefined]);
  });
});
