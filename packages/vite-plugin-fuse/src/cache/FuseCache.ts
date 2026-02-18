import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../../package.json";
import type { FusedPackage } from "../core/FusedPackage";
import type { ViteFuse } from "../core/ViteFuse";
import { eventTypes } from "../events";
import type { BuildPackageOptions } from "../types";
import { encodeMtime } from "../utils/serialize";
import type { CacheInputFile, CacheSubpathEntry, FuseCacheMetadata } from "./cache-helpers";
import { validateInputFiles } from "./cache-helpers";
import type { FuseFileContents } from "./fuse-format";
import { readFuseFile, writeFuseFile } from "./fuse-format";

/** Combined version key for cache hash: `"packageVersion:viteVersion"`. */
const VERSION_KEY = `${PACKAGE_VERSION}:${VITE_VERSION}`;

/**
 * Manages disk caching of fused output bundles in a single binary `.fuse` file.
 *
 * Each package's cache is a single file containing a binary header, JSON metadata,
 * bundle code, and sourcemap. Validation reads only the small header + metadata
 * section; code and map are loaded only on cache hit.
 *
 * This class is only instantiated when caching is enabled. When caching is
 * disabled ({@link ViteFuse.cache} returns `null`), no `FuseCache` is created.
 *
 * Instantiate via the plugin's {@link ViteFuse.createCache} method.
 */
export class FuseCache {
  /** Back-reference to the owning ViteFuse instance. */
  public readonly owner: ViteFuse;

  /**
   * @param owner The owning ViteFuse instance.
   */
  public constructor(owner: ViteFuse) {
    this.owner = owner;
  }

  /**
   * Validates the `.fuse` cache file and, on hit, returns the cached
   * bundle data and metadata.
   *
   * The binary-header config hash is compared first — if it doesn't match
   * the metadata JSON is never parsed.  This avoids deserialising the
   * potentially large `inputFiles` array (thousands of entries in big
   * packages) when the cache was written for a different version or
   * configuration.
   *
   * Returns the loaded data on cache hit, or `null` on miss / error.
   * The caller is responsible for storing the result on the package and
   * restoring subpath metadata.
   */
  public async tryLoad(pkg: FusedPackage, options: BuildPackageOptions): Promise<FuseFileContents | null> {
    const cacheFile = pkg.cacheFile;
    if (!cacheFile) {
      return null;
    }

    const expectedHash = this.computeCacheHash(pkg);

    try {
      // Single file open: compare header hash first, then parse + validate
      // metadata, then lazily inflate code + map only on cache hit.
      return await readFuseFile(cacheFile, async (info, readPayload) => {
        // Fast-path: reject stale cache without parsing metadata
        if (info.configHash !== expectedHash) {
          return null;
        }

        if (!(await validateInputFiles(info.metadata, options))) {
          return null;
        }
        const loadResult = await readPayload();
        return {
          loadResult,
          metadata: info.metadata,
          configHash: info.configHash,
          bundleSize: info.bundleSize,
          moduleCount: info.moduleCount,
        };
      });
    } catch {
      return null;
    }
  }

  /**
   * Writes the bundle as a single binary `.fuse` file.
   *
   * Serialises the metadata JSON, bundle code, and sourcemap into a single
   * buffer with a 32-byte binary header, then writes it atomically via a
   * temp file + rename.
   */
  public async writeBundle(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    inputFiles?: string[] | null
  ): Promise<void> {
    const br = pkg.bundleResult;
    if (!br) {
      return;
    }

    const meta = await this.buildCacheMetadata(pkg, options, inputFiles ?? null);
    if (!meta) {
      return;
    }

    const cachePath = pkg.cacheFile;
    if (!cachePath) {
      return;
    }
    try {
      await writeFuseFile(cachePath, meta, br.loadResult, this.computeCacheHash(pkg), br.moduleCount);
    } catch (err) {
      pkg.emit(new eventTypes.CacheWriteFailedEvent(pkg.owner, pkg, cachePath, err));
    }
  }

  /**
   * Assembles the {@link FuseCacheMetadata} object for a completed build.
   *
   * Stats all input files in parallel, collects subpath export entries,
   * and returns the fully populated metadata — or `null` if any input
   * file cannot be stat'd (the cache write is aborted in that case).
   *
   * Override to inject custom metadata fields, change how input files are
   * validated, or skip caching entirely for certain packages.
   */
  protected async buildCacheMetadata(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    inputFiles: string[] | null
  ): Promise<FuseCacheMetadata | null> {
    // Stat all input files in parallel for mtime + size metadata.
    const rawInputFiles = inputFiles ?? [];
    const len = rawInputFiles.length;
    const root = options.root;
    const statPromises = new Array<Promise<CacheInputFile | null>>(len);
    for (let i = 0; i < len; ++i) {
      const filePath = rawInputFiles[i];
      statPromises[i] = stat(filePath).then(
        (st): CacheInputFile => ({
          path: path.relative(root, filePath),
          mtime: encodeMtime(st.mtimeMs),
          size: st.size,
        }),
        (): null => null
      );
    }
    const statResults = await Promise.all(statPromises);
    for (let i = 0; i < len; ++i) {
      if (!statResults[i]) {
        pkg.emit(new eventTypes.CacheStatFailedEvent(pkg.owner, pkg, rawInputFiles[i]));
        return null;
      }
    }
    const files = statResults as CacheInputFile[];

    // Build subpath entries for cache restoration.
    const si = pkg.subpathInfo;
    let subpathEntries: CacheSubpathEntry[] | null = null;
    if (si && si.subpaths.length > 0) {
      const subs = si.subpaths;
      subpathEntries = [];
      // First entry is always the main entry — stored without liveBindingExports.
      const main = subs[0];
      subpathEntries.push({
        specifier: main.specifier,
        exportNames: main.exportNames,
        hasDefaultExport: main.hasDefaultExport,
      });
      // Remaining entries are subpaths — include liveBindingExports.
      for (let i = 1, slen = subs.length; i < slen; ++i) {
        const s = subs[i];
        subpathEntries.push({
          specifier: s.specifier,
          exportNames: s.exportNames,
          hasDefaultExport: s.hasDefaultExport,
          liveBindingExports: s.liveBindingExports,
        });
      }
    }

    return {
      inputFiles: files,
      subpaths: subpathEntries,
    };
  }

  /**
   * Computes the MD5 config hash (hex string) stored in the `.fuse`
   * binary header for fast cache-miss detection.
   *
   * The hash combines the version key (cache format + plugin + Vite
   * versions) with the package's config hash, so any version upgrade or
   * configuration change produces a different hash — and the cached file
   * is rejected before the metadata JSON is ever parsed.
   */
  protected computeCacheHash(pkg: FusedPackage): string {
    const hash = createHash("md5");
    hash.update(VERSION_KEY);
    hash.update("\0");
    hash.update(pkg.resolveConfigHash());
    return hash.digest("hex");
  }
}
