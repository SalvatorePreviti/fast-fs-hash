/**
 * The environment git would run with, as {@link GitRepository} and the watcher take it: the variables read here alone.
 *
 * @module
 */

import type { NativeGitEnv, NativeGitRepositoryEnv } from "../core/init-native";

export type GitVariables = Readonly<Record<string, string | undefined>>;

const isWindows = process.platform === "win32";

/** A count as git reads one. */
const CONFIG_COUNT = /^(?:[\t-\r ]*(?:\+?\d+|-0+))?$/;
const CONFIG_COUNT_MAX = 0x7fffffff;

/** {@link NativeGitEnv.config}; `undefined`: the environment sets none. */
function configOf(env: GitVariables): string[] | null | undefined {
  const counted = env.GIT_CONFIG_COUNT ?? "";
  const parameters = env.GIT_CONFIG_PARAMETERS ?? "";
  if (!counted && !parameters) {
    return undefined;
  }
  const count = Number(counted);
  if (!CONFIG_COUNT.test(counted) || count > CONFIG_COUNT_MAX) {
    return null;
  }
  const config = [parameters];
  for (let i = 0; i < count; ++i) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (key === undefined || value === undefined) {
      return null;
    }
    config.push(key, value);
  }
  return config;
}

/** {@link NativeGitRepositoryEnv.pathspecs}. */
function pathspecsOf(env: GitVariables): string[] | undefined {
  const { GIT_LITERAL_PATHSPECS, GIT_GLOB_PATHSPECS, GIT_NOGLOB_PATHSPECS, GIT_ICASE_PATHSPECS } = env;
  return GIT_LITERAL_PATHSPECS || GIT_GLOB_PATHSPECS || GIT_NOGLOB_PATHSPECS || GIT_ICASE_PATHSPECS
    ? [GIT_LITERAL_PATHSPECS ?? "", GIT_GLOB_PATHSPECS ?? "", GIT_NOGLOB_PATHSPECS ?? "", GIT_ICASE_PATHSPECS ?? ""]
    : undefined;
}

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
    config: configOf(env),
  };
}

/** What a repository's methods take from the environment. Where git would read what is not read here, or fail, a flag
 *  says so: the methods it touches have no answer. */
export interface GitRepositoryEnv {
  readonly native: NativeGitRepositoryEnv;
  /** `GIT_ATTR_SOURCE`: a file's attributes are read from a tree. */
  readonly attributesElsewhere: boolean;
  /** `GIT_CONFIG`: `git config` lists that file alone. */
  readonly configElsewhere: boolean;
  /** `GIT_REFERENCE_BACKEND`: the refs are stored elsewhere. */
  readonly refsElsewhere: boolean;
  /** `GIT_ATTR_SOURCE`, or `GIT_BASENAME_FACTOR`, by which renames are scored: a diff may differ. */
  readonly diffElsewhere: boolean;
  /** Other refs or parents of a commit than those read here. */
  readonly historyElsewhere: boolean;
}

export function gitRepositoryEnv(env: GitVariables): GitRepositoryEnv {
  const replaced = env.GIT_NO_REPLACE_OBJECTS === undefined;
  const attributesElsewhere = env.GIT_ATTR_SOURCE !== undefined;
  const refsElsewhere = env.GIT_REFERENCE_BACKEND !== undefined;
  return {
    native: {
      ...gitEnv(env),
      gitDir: env.GIT_DIR,
      commonDir: env.GIT_COMMON_DIR,
      workTree: env.GIT_WORK_TREE,
      indexFile: env.GIT_INDEX_FILE,
      objects: env.GIT_OBJECT_DIRECTORY,
      alternates: env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
      replaced: replaced && env.GIT_REPLACE_REF_BASE !== undefined ? null : replaced,
      pathspecs: pathspecsOf(env),
      timeZone: env.TZ,
      dateNow: env.GIT_TEST_DATE_NOW,
      otherOwner: env.GIT_TEST_ASSUME_DIFFERENT_OWNER ?? "",
      sudoUser: env.SUDO_UID ?? "",
    },
    attributesElsewhere,
    configElsewhere: env.GIT_CONFIG !== undefined,
    refsElsewhere,
    diffElsewhere: attributesElsewhere || env.GIT_BASENAME_FACTOR !== undefined,
    historyElsewhere: refsElsewhere || env.GIT_GRAFT_FILE !== undefined || env.GIT_SHALLOW_FILE !== undefined,
  };
}
