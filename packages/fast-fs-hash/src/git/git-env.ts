/**
 * The environment git would run with, as {@link GitRepository} and the watcher take it: the variables read here alone.
 *
 * @module
 */

import type { NativeGitEnv, NativeGitRepositoryEnv } from "../core/init-native";
import type { GitConfigEntry } from "./git-types";

export type GitVariables = Readonly<Record<string, string | undefined>>;

const isWindows = process.platform === "win32";

/** What git finds its config and its ignore files by, and what bounds its search for the work tree. */
export function gitEnv(env: GitVariables): NativeGitEnv {
  return {
    home: env.HOME || (isWindows ? env.USERPROFILE : undefined) || "",
    xdgConfigHome: env.XDG_CONFIG_HOME ?? "",
    configGlobal: env.GIT_CONFIG_GLOBAL ?? null,
    configSystem: env.GIT_CONFIG_SYSTEM ?? null,
    noSystem: env.GIT_CONFIG_NOSYSTEM ?? "",
    attrNoSystem: env.GIT_ATTR_NOSYSTEM ?? "",
    acrossFilesystem: env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "",
    path: env.PATH ?? "",
    developerDir: env.DEVELOPER_DIR ?? "",
    ceilings: env.GIT_CEILING_DIRECTORIES ?? "",
  };
}

/** What a repository's methods take from the environment. Where git would read what is not read here, or fail, a flag
 *  says so: the methods it touches have no answer. */
export interface GitRepositoryEnv {
  readonly native: NativeGitRepositoryEnv;
  /** The entries of `GIT_CONFIG_COUNT`, which git lists last; `null`: git fails on them, or one may include a file or
   *  be a URL a file's `hasconfig:` condition asks for. */
  readonly entries: readonly GitConfigEntry[] | null;
  /** Config set here may change which entries are tracked, untracked or ignored. */
  readonly configDecides: boolean;
  /** It may change a file's attributes, as the variables naming a tree for them do. */
  readonly attributesDecide: boolean;
  /** `GIT_CONFIG`: `git config` lists that file alone. */
  readonly configElsewhere: boolean;
  /** `GIT_REFERENCE_BACKEND`: the refs are stored elsewhere. */
  readonly refsElsewhere: boolean;
  /** Other objects or scores than those read here. */
  readonly objectsElsewhere: boolean;
  /** Other refs, objects or parents of a commit than those read here. */
  readonly historyElsewhere: boolean;
  /** Other refs or objects than those read here, or config or attributes, that may change what `git status` prints. */
  readonly changesElsewhere: boolean;
  /** Git reads `refs/replace`. */
  readonly replaced: boolean;
}

/** A git boolean, but for a number with a unit or in another base; git fails on no boolean. */
const GIT_BOOLEAN = /^(?:|true|yes|on|false|no|off|0|[1-9]\d{0,8})$/i;
const CONFIG_KEY = /^([a-z\d-]*)(\.[^\n]*)?\.([a-z][a-z\d-]*)$/i;
/** The sections that can change which entries are tracked, untracked or ignored; `attr` a file's attributes too. */
const DECIDING_KEY = /^(?:core|extensions|include|includeif|sparse)\./i;
const ATTRIBUTES_KEY = /^attr\./i;
/** The sections that say which of a submodule's changes `git status` counts. */
const SUBMODULES_KEY = /^(?:diff|status|submodule)\./i;

/** The entries of `GIT_CONFIG_COUNT`; see {@link GitRepositoryEnv.entries}. */
function entriesOf(env: GitVariables, count: number): GitConfigEntry[] | null {
  const entries: GitConfigEntry[] = [];
  for (let i = 0; i < count; ++i) {
    const key = CONFIG_KEY.exec(env[`GIT_CONFIG_KEY_${i}`] ?? "");
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (key === null || value === undefined || (key[1] === "" && key[2] === undefined)) {
      return null;
    }
    const name = `${key[1]!.toLowerCase()}${key[2] ?? ""}.${key[3]!.toLowerCase()}`;
    // Node reads a byte that is not UTF-8 as U+FFFD
    if (/^include(?:if)?\.|^remote\..*\.url$/.test(name) || (name + value).includes("\u{fffd}")) {
      return null;
    }
    entries.push([name, value]);
  }
  return entries;
}

/** Whether a key of `GIT_CONFIG_COUNT` is in a section `deciding` matches, or is missing: git fails. */
function anyKey(env: GitVariables, count: number, deciding: RegExp): boolean {
  for (let i = 0; i < count; ++i) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    if (key === undefined || deciding.test(key)) {
      return true;
    }
  }
  return false;
}

export function gitRepositoryEnv(env: GitVariables): GitRepositoryEnv {
  const counted = env.GIT_CONFIG_COUNT ?? "";
  const count = Number(counted);
  // Parameters are what `git -c` hands the commands it runs, in a quoting of its own
  const refused =
    !!env.GIT_CONFIG_PARAMETERS || !/^\d*$/.test(counted) || !GIT_BOOLEAN.test(env.GIT_CONFIG_NOSYSTEM ?? "");
  const configDecides = refused || anyKey(env, count, DECIDING_KEY);
  const attributesDecide = configDecides || env.GIT_ATTR_SOURCE !== undefined || anyKey(env, count, ATTRIBUTES_KEY);
  const refsElsewhere = env.GIT_REFERENCE_BACKEND !== undefined;
  const objectsElsewhere =
    env.GIT_REPLACE_REF_BASE !== undefined ||
    env.GIT_ATTR_SOURCE !== undefined ||
    env.GIT_BASENAME_FACTOR !== undefined;
  return {
    native: {
      ...gitEnv(env),
      gitDir: env.GIT_DIR,
      commonDir: env.GIT_COMMON_DIR,
      workTree: env.GIT_WORK_TREE,
      indexFile: env.GIT_INDEX_FILE,
      objects: env.GIT_OBJECT_DIRECTORY,
      alternates: env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    },
    entries: refused ? null : entriesOf(env, count),
    configDecides,
    attributesDecide,
    configElsewhere: env.GIT_CONFIG !== undefined,
    refsElsewhere,
    objectsElsewhere,
    historyElsewhere:
      refsElsewhere ||
      env.GIT_REPLACE_REF_BASE !== undefined ||
      env.GIT_GRAFT_FILE !== undefined ||
      env.GIT_SHALLOW_FILE !== undefined,
    changesElsewhere: attributesDecide || refsElsewhere || objectsElsewhere || anyKey(env, count, SUBMODULES_KEY),
    replaced: env.GIT_NO_REPLACE_OBJECTS === undefined,
  };
}
