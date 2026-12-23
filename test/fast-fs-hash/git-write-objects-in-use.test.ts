import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { GitNewObject } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { askGitSync, readGit, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("git-write-objects-in-use");
const isWindows = process.platform === "win32";
const isRoot = process.getuid?.() === 0;

type Config = readonly [key: string, value: string][];

const blob = (text: string): GitNewObject => ({ type: "blob", data: Buffer.from(text) });
const idOf = ({ type, data }: GitNewObject) =>
  createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");
const blobs = (count: number, name = "f") => Array.from({ length: count }, (_unused, i) => blob(`${name} ${i}\n`));

describe("GitRepository.writeObjects in a repository in use", () => {
  let root = "";
  let objects = "";
  let made = 0;

  beforeEach(() => {
    root = join(ROOT, String(made++));
    objects = join(root, ".git", "objects");
    mkdirSync(root, { recursive: true });
    runGit(root, ["init", "-q"]);
  });

  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  /** The environment that gives git, and a GitRepository, `config` over the files'. */
  const envOf = (config: Config, more: Record<string, string> = {}) => ({
    ...process.env,
    ...more,
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], i) => [
        [`GIT_CONFIG_KEY_${i}`, key],
        [`GIT_CONFIG_VALUE_${i}`, value],
      ]),
    ),
  });
  const opened = (config: Config = [], more?: Record<string, string>) =>
    new GitRepository({ root, env: envOf(config, more) });
  const looseOf = (id: string, folder = objects) => join(folder, id.slice(0, 2), id.slice(2));
  const files = (folder = objects) =>
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  const packs = () => files().filter((path) => path.endsWith(".pack"));
  const age = (path: string) => utimesSync(path, 1000, 1000);
  const isYoung = (path: string) => statSync(path).mtimeMs > 1e12;

  it("writes a file each below a hundred, a pack from there on, which git reads", async () => {
    const few = blobs(99);
    expect(await opened().writeObjects(few)).toEqual(few.map(idOf));
    expect(files().sort()).toEqual(few.map((object) => looseOf(idOf(object))).sort());

    const many = blobs(100, "g");
    expect(opened().writeObjectsSync(many)).toEqual(many.map(idOf));
    expect(packs()).toHaveLength(1);
    expect(files()).toHaveLength(99 + 2);
    expect(readGit(root, ["fsck", "--full", "--strict", "--no-dangling"]).toString()).toBe("");
    const listed = readGit(root, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).toString();
    expect(listed.trim().split("\n")).toEqual([...few, ...many].map(idOf).sort());
  });

  it("takes objects that name others of the call or of one before, their names bytes that are no UTF-8", () => {
    const repository = opened();
    const file = blob("a");
    const entry = (mode: string, name: Buffer, id: string) =>
      Buffer.concat([Buffer.from(`${mode} `), name, Buffer.from([0]), Buffer.from(id, "hex")]);
    const folder: GitNewObject = { type: "tree", data: entry("100644", Buffer.from([0xe9, 0xff]), idOf(file)) };
    const top: GitNewObject = { type: "tree", data: entry("40000", Buffer.from("d"), idOf(folder)) };
    const by = "a <a@b.c> 1 +0000";
    const commit = (parents: string): GitNewObject => ({
      type: "commit",
      data: Buffer.from(`tree ${idOf(top)}\n${parents}author ${by}\ncommitter ${by}\n\nm\n`),
    });
    const first = commit("");
    expect(repository.writeObjectsSync([first, top, folder, file])).toEqual([first, top, folder, file].map(idOf));
    const second = commit(`parent ${idOf(first)}\n`);
    expect(repository.writeObjectsSync([second])).toEqual([idOf(second)]);
    runGit(root, ["update-ref", "refs/heads/x", idOf(second)]);
    expect(readGit(root, ["fsck", "--full", "--strict"]).toString()).toBe("");
    expect(readGit(root, ["ls-tree", "-r", "-z", "--name-only", "x"])).toEqual(
      Buffer.from([0x64, 0x2f, 0xe9, 0xff, 0]),
    );
  });

  // What git fetch leaves of three objects, asked of git 2.98
  it.each<[config: Config, packed: boolean]>([
    [[["fetch.unpackLimit", "3"]], true],
    [[["fetch.unpackLimit", "4"]], false],
    [
      [
        ["fetch.unpackLimit", "0"],
        ["transfer.unpackLimit", "2"],
      ],
      false,
    ],
    [
      [
        ["fetch.unpackLimit", "-1"],
        ["transfer.unpackLimit", "2"],
      ],
      true,
    ],
    [
      [
        ["fetch.unpackLimit", "100"],
        ["transfer.unpackLimit", "2"],
      ],
      false,
    ],
    [[["transfer.unpackLimit", "2"]], true],
    [[["transfer.unpackLimit", "-1"]], false],
    [[["fetch.unpackLimit", "1k"]], false],
  ])("counts by %j", (config, packed) => {
    opened(config).writeObjectsSync(blobs(3));
    expect(packs()).toHaveLength(packed ? 1 : 0);
    expect(files()).toHaveLength(packed ? 2 : 3);
  });

  it.each<[key: string, value: string]>([
    ["fetch.unpackLimit", "x"],
    ["transfer.unpackLimit", ""],
    ["core.sharedRepository", "0400"],
    ["core.sharedRepository", "some"],
    ["core.sharedRepository", "-1"],
  ])("is null under %s=%s, which git refuses or alone can tell, and says so", async (key, value) => {
    const told: string[] = [];
    const repository = new GitRepository({
      root,
      env: envOf([[key, value]]),
      onNull: (_method, reason) => told.push(reason),
    });
    expect(await repository.writeObjects(blobs(1))).toBeNull();
    expect(told).toEqual([`config ${key.toLowerCase()}`]);
    expect(files()).toEqual([]);
  });

  it("makes one there young in place of writing it: loose, in a pack, or in an alternate", () => {
    const [loose, packed, lent, lentPacked] = blobs(4);
    const other = join(ROOT, `other-${made}`);
    mkdirSync(other);
    runGit(other, ["init", "-q"]);
    const lender = join(other, ".git", "objects");
    new GitRepository({ root: other }).writeObjectsSync([lentPacked!, ...blobs(2, "g")], { fresh: true });
    new GitRepository({ root: other }).writeObjectsSync([lent!]);
    writeFileSync(join(objects, "info", "alternates"), `${lender}\n`);
    opened().writeObjectsSync([packed!, ...blobs(2, "h")], { fresh: true });
    opened().writeObjectsSync([loose!]);
    const there = [...files(), ...files(lender)];
    there.forEach(age);

    const all = [loose!, packed!, lent!, lentPacked!];
    expect(opened().writeObjectsSync(all)).toEqual(all.map(idOf));

    expect([...files(), ...files(lender)].sort()).toEqual(there.sort());
    const touched = [looseOf(idOf(loose!)), looseOf(idOf(lent!), lender)];
    expect(there.map((path) => [path, isYoung(path)])).toEqual(
      there.map((path) => [path, path.endsWith(".pack") || touched.includes(path)]),
    );
  });

  it.runIf(process.platform === "darwin")(
    "writes its own copy of one whose file in an alternate cannot be made young",
    () => {
      const [lent] = blobs(1);
      const other = join(ROOT, `other-${made}`);
      mkdirSync(other);
      runGit(other, ["init", "-q"]);
      const lender = join(other, ".git", "objects");
      new GitRepository({ root: other }).writeObjectsSync([lent!]);
      writeFileSync(join(objects, "info", "alternates"), `${lender}\n`);
      const path = looseOf(idOf(lent!), lender);
      age(path);
      execFileSync("chflags", ["uchg", path]); // the owner may set the time of any other file
      try {
        expect(opened().writeObjectsSync([lent!])).toEqual([idOf(lent!)]);
      } finally {
        execFileSync("chflags", ["nouchg", path]);
      }
      expect(files()).toContain(looseOf(idOf(lent!)));
      expect(isYoung(path)).toBe(false);
    },
  );

  it("writes one again that only a cruft pack has, as git does", () => {
    const [lost] = blobs(1);
    opened().writeObjectsSync([lost!]);
    runGit(root, ["repack", "-q", "-a", "-d", "--cruft"]);
    expect(files().filter((path) => path.endsWith(".mtimes"))).toHaveLength(1);
    expect(existsSync(looseOf(idOf(lost!)))).toBe(false);
    opened().writeObjectsSync([lost!]);
    expect(existsSync(looseOf(idOf(lost!)))).toBe(true);
  });

  it("writes one again whose file a power cut left empty", () => {
    const [cut] = blobs(1);
    mkdirSync(join(objects, idOf(cut!).slice(0, 2)));
    writeFileSync(looseOf(idOf(cut!)), "");
    expect(opened().writeObjectsSync([cut!])).toEqual([idOf(cut!)]);
    expect(readGit(root, ["cat-file", "blob", idOf(cut!)])).toEqual(cut!.data);
  });

  it.each<[what: string, cut: (pack: Buffer) => Buffer]>([
    ["empty", () => Buffer.alloc(0)],
    ["without its end", (pack) => pack.subarray(0, -1)],
    ["with zeros for its start", (pack) => Buffer.concat([Buffer.alloc(12), pack.subarray(12)])],
  ])("writes one again whose pack a power cut left %s", (_what, cut) => {
    const all = blobs(3);
    const repository = opened();
    repository.writeObjectsSync(all, { fresh: true });
    const [pack] = packs();
    repository.readSync([idOf(all[0]!)]); // which may keep the pack as it was
    chmodSync(pack!, 0o644);
    writeFileSync(pack!, cut(readFileSync(pack!)));
    expect(repository.writeObjectsSync(all)).toEqual(all.map(idOf));
    expect(all.map((object) => existsSync(looseOf(idOf(object))))).toEqual([true, true, true]);
    expect(readGit(root, ["cat-file", "blob", idOf(all[0]!)])).toEqual(all[0]!.data);
  });

  it("writes where GIT_OBJECT_DIRECTORY says, and takes what GIT_ALTERNATE_OBJECT_DIRECTORIES has as there", () => {
    const own = join(ROOT, `own-${made}`);
    mkdirSync(own);
    const [there, fresh] = blobs(2);
    opened().writeObjectsSync([there!]);
    age(looseOf(idOf(there!)));
    const repository = opened([], { GIT_OBJECT_DIRECTORY: own, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects });
    repository.writeObjectsSync([there!, fresh!]);
    expect(files(own)).toEqual([looseOf(idOf(fresh!), own)]);
    expect(files()).toEqual([looseOf(idOf(there!))]);
    expect(isYoung(looseOf(idOf(there!)))).toBe(true);
  });

  it.skipIf(isWindows)("gives files and folders the modes git does under core.sharedRepository", () => {
    const plain = ["umask", "false", "0", "group", "true", "1", "all", "world", "everybody", "2", "0660", "0640"];
    const others = [
      "0600",
      "0666",
      "0777",
      "640",
      "on",
      "yes",
      "00",
      "no",
      "off",
      "",
      "01777",
      "02770",
      "0400",
      "3000",
    ];
    const careless = [
      "Group",
      "TRUE",
      "-0",
      " 0660",
      "0660 ",
      "+660",
      "0x1b0",
      "9",
      "4",
      "0680",
      "1k",
      "00002",
      "u=rw",
    ];
    const [byGit, byUs]: [Record<string, unknown>, Record<string, unknown>] = [{}, {}];
    for (const value of [...plain, ...others, ...careless]) {
      const env = envOf([["core.sharedRepository", value]]);
      const modes = (object: GitNewObject) => {
        const path = looseOf(idOf(object));
        const mode = [path, join(path, "..")].map((each) => (statSync(each).mode & 0o7777).toString(8));
        rmSync(join(path, ".."), { recursive: true, force: true });
        return mode;
      };
      const [theirs, ours] = [blob(`git ${value}`), blob(`us ${value}`)];
      const asked = askGitSync(root, ["hash-object", "-w", "--stdin"], { env, input: Buffer.from(theirs.data) });
      byGit[value] = asked.code === 0 ? modes(theirs) : null;
      byUs[value] = new GitRepository({ root, env }).writeObjectsSync([ours]) && modes(ours);
    }
    expect(byUs).toEqual(byGit);
  });

  it.skipIf(isWindows)("goes by the last core.sharedRepository alone, as git does", () => {
    const key = "core.sharedRepository";
    const [object] = blobs(1);
    expect(
      opened([
        [key, "group"],
        [key, "some"],
      ]).writeObjectsSync([object!]),
    ).toBeNull();
    expect(
      opened([
        [key, "some"],
        [key, "0640"],
      ]).writeObjectsSync([object!]),
    ).toEqual([idOf(object!)]);
    expect(statSync(looseOf(idOf(object!))).mode & 0o777).toBe(0o440);
  });

  it("syncs a loose file and a pack as git does, by core.fsync, core.fsyncMethod and core.fsyncObjectFiles", () => {
    const trace = join(ROOT, `trace-${made}`);
    const source = blobs(3, "s");
    opened().writeObjectsSync(source, { fresh: true });
    const pack = readFileSync(packs()[0]!);
    /** The files git, or we, hand to the disk, and those waited for in full; git's index of a pack by offset apart. */
    const byGit = (args: string[], config: Config, input: Buffer) => {
      writeFileSync(trace, "");
      const env = envOf([...config, ["pack.writeReverseIndex", "false"]], { GIT_TRACE2_EVENT: trace });
      runGit(root, args, { env, input });
      const counted = readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line.includes('"category":"fsync"') && !line.includes('"event":"th_counter"'));
      return ["writeout-only", "hardware-flush"].map((name) =>
        Number(counted.find((line) => line.includes(`"${name}"`))?.match(/"count":(\d+)/)?.[1] ?? 0),
      );
    };
    const byUs = (count: number, config: Config) => {
      const before = binding.gitSyncsForTests();
      opened(config).writeObjectsSync(blobs(count, `${JSON.stringify(config)} ${count}`));
      return binding.gitSyncsForTests().map((syncs, i) => syncs - before[i]!);
    };
    const words = [
      "loose-object",
      "pack",
      "none",
      "objects",
      "committed",
      "added",
      "all",
      "default",
      "derived-metadata",
    ];
    const odd = ["-pack", "none,loose-object", "loose-object,none", "all,-pack", "-pack,pack", "Pack", " loose-object"];
    const odder = ["loose-object ", "pack,", ",", "", "-all", "reference,index", "none,none", "all,none,-loose-object"];
    const starts = [
      "loose",
      "obj",
      "com",
      "c",
      "a",
      "p",
      "d",
      "i",
      "n",
      "no",
      "-pac",
      "-p",
      "-obj",
      "all,-loose",
      "Loose",
    ];
    const dashes = ["-", "-,all", "all,-", "loose,-,-pack", "- pack", "-none", "none,", "none,-"];
    const ofIndex = ["pack-metadata", "-pack-metadata", "-derived-metadata", "none,pack-metadata", "none,objects"];
    const alone = ["none,pack", "none,pac", "none,committed", "none,added", "none,all", "none,derived"];
    const fsyncs = [...words, ...odd, "bogus", ...odder, ...starts, ...dashes, ...ofIndex, ...alone];
    const configs: Config[] = [
      [],
      ...fsyncs.map((value): Config => [["core.fsync", value]]),
      ...["fsync", "writeout-only", "batch", "Fsync", ""].flatMap((method): Config[] => [
        [["core.fsyncMethod", method]],
        [
          ["core.fsyncMethod", method],
          ["core.fsync", "all"],
        ],
      ]),
      ...["true", "false"].map((value): Config => [["core.fsyncObjectFiles", value]]),
      [
        ["core.fsyncObjectFiles", "true"],
        ["core.fsync", "none"],
      ],
    ];
    const wrong: unknown[] = [];
    for (const config of configs) {
      const loose = byGit(["hash-object", "-w", "--stdin"], config, Buffer.from(`git ${JSON.stringify(config)}`));
      const packed = byGit(["index-pack", "--stdin"], config, pack);
      const ours = [byUs(1, config), byUs(3, [...config, ["fetch.unpackLimit", "3"]])];
      if (JSON.stringify(ours) !== JSON.stringify([loose, packed])) {
        wrong.push({ config, git: [loose, packed], ours });
      }
    }
    expect(wrong).toEqual([]);
  });

  it("waits for the last of a batch in full, for the others till they are handed over; for none where fresh", () => {
    const counted = (count: number, options?: { fresh: boolean }) => {
      const before = binding.gitSyncsForTests();
      const config: Config = [
        ["core.fsync", "all"],
        ["core.fsyncMethod", "batch"],
      ];
      opened(config).writeObjectsSync(blobs(count, `${count} ${options?.fresh}`), options);
      return binding.gitSyncsForTests().map((syncs, i) => syncs - before[i]!);
    };
    expect(counted(5)).toEqual([4, 1]);
    expect(counted(1)).toEqual([0, 1]);
    expect(counted(100)).toEqual([0, 2]);
    expect(counted(5, { fresh: true })).toEqual([0, 0]);
  });

  it.skipIf(isWindows || isRoot)("leaves nothing where one of its files cannot be written", () => {
    const all = blobs(8);
    const last = join(objects, idOf(all[7]!).slice(0, 2));
    mkdirSync(last, { mode: 0o555 });
    try {
      expect(() => opened().writeObjectsSync(all)).toThrow(expect.objectContaining({ code: "EACCES" }));
    } finally {
      chmodSync(last, 0o755);
    }
    expect(files()).toEqual([]);
    expect(opened().writeObjectsSync(all)).toEqual(all.map(idOf));
  });
});
