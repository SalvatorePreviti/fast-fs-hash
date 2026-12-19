/**
 * The environment git would run with, as {@link GitRepository} and the watcher take it: the variables read here alone.
 *
 * @module
 */

import { isMainThread } from "node:worker_threads";

import type { NativeGitEnv, NativeGitRareEnv, NativeGitRepositoryEnv } from "../core/init-native";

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

/** {@link NativeGitRareEnv.pathspecs}. */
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
    path: env.PATH ?? null,
    developerDir: env.DEVELOPER_DIR ?? "",
    ceilings: env.GIT_CEILING_DIRECTORIES ?? "",
    config: configOf(env),
  };
}

const processEnv = process.env;

/** What the programs a repository starts get of `env`: `true`, all of this process's, or the `NAME=value` of each.
 *  A worker's `process.env` is a copy of it that may differ. */
export function programEnv(env: GitVariables): true | string[] {
  if (env === processEnv && isMainThread) {
    return true;
  }
  const variables: string[] = [];
  // The inherited ones too, as each method reads them
  for (const name in env) {
    const value = env[name];
    if (value !== undefined) {
      variables.push(`${name}=${value}`);
    }
  }
  return variables;
}

/** What a repository's methods take from the environment. Where git would read what is not read here, or fail, a flag
 *  says so: the methods it touches have no answer. */
export interface GitRepositoryEnv {
  readonly native: NativeGitRepositoryEnv;
  /** `GIT_ATTR_SOURCE`: a file's attributes are read from a tree. */
  readonly attributesElsewhere: boolean;
  /** `GIT_ATTR_SOURCE`, or `GIT_BASENAME_FACTOR`, by which renames are scored: a diff may differ. */
  readonly diffElsewhere: boolean;
}

function rareEnv(env: GitVariables): NativeGitRareEnv | undefined {
  const commonDir = env.GIT_COMMON_DIR;
  const configFile = env.GIT_CONFIG;
  const refStorage = env.GIT_REFERENCE_BACKEND;
  const objects = env.GIT_OBJECT_DIRECTORY;
  const alternates = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const dateNow = env.GIT_TEST_DATE_NOW;
  const otherOwner = env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
  const sudoUser = env.SUDO_UID;
  const graftFile = env.GIT_GRAFT_FILE;
  const shallowFile = env.GIT_SHALLOW_FILE;
  const noReplace = env.GIT_NO_REPLACE_OBJECTS;
  const replaceBase = noReplace === undefined ? env.GIT_REPLACE_REF_BASE : null;
  const pathspecs = pathspecsOf(env);
  const places = commonDir ?? configFile ?? refStorage ?? objects ?? alternates ?? graftFile ?? shallowFile;
  const set = places ?? noReplace ?? replaceBase ?? pathspecs ?? dateNow ?? otherOwner ?? sudoUser;
  return set === undefined
    ? undefined
    : {
        commonDir,
        configFile,
        refStorage,
        objects,
        alternates,
        graftFile,
        shallowFile,
        replaceBase,
        pathspecs,
        dateNow,
        otherOwner,
        sudoUser,
      };
}

export function gitRepositoryEnv(env: GitVariables): GitRepositoryEnv {
  return {
    native: {
      ...gitEnv(env),
      gitDir: env.GIT_DIR,
      workTree: env.GIT_WORK_TREE,
      pwd: env.PWD,
      indexFile: env.GIT_INDEX_FILE,
      timeZone: env.TZ,
      rare: rareEnv(env),
    },
    attributesElsewhere: env.GIT_ATTR_SOURCE !== undefined,
    diffElsewhere: env.GIT_ATTR_SOURCE !== undefined || env.GIT_BASENAME_FACTOR !== undefined,
  };
}
