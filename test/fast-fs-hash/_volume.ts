import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { tmpRoot } from "./_tmp-root";

const darwin = process.platform === "darwin";

/** Whether a test can mount a volume: a disk image on macOS, a tmpfs on Linux as root (the container given
 *  FFH_TEST_AT_ROOT=1, run --privileged). */
export const MOUNTS =
  darwin || (process.platform === "linux" && process.env["FFH_TEST_AT_ROOT"] === "1" && process.getuid?.() === 0);

/** An empty volume, mounted on one folder at a time. */
export class TestVolume {
  readonly #folder: string;
  readonly #image: string;

  /** `name`: of its own folder of temporary files, no other test's. */
  public constructor(name: string) {
    this.#folder = tmpRoot(name);
    this.#image = join(this.#folder, "v.dmg");
  }

  /** Makes its image, before the first mount. */
  public create(): void {
    if (darwin) {
      this.clean();
      mkdirSync(this.#folder, { recursive: true });
      execFileSync("hdiutil", ["create", "-quiet", "-size", "2m", "-fs", "HFS+", "-volname", "ffh", this.#image]);
    }
  }

  public clean(): void {
    rmSync(this.#folder, { recursive: true, force: true });
  }

  /** Mounts it, empty, on the folder `at`; the unmount it returns. */
  public mount(at: string): () => void {
    if (darwin) {
      const how = ["-quiet", "-nobrowse", "-noverify", "-noautoopen", "-mountpoint", at];
      execFileSync("hdiutil", ["attach", ...how, this.#image]);
    } else {
      execFileSync("mount", ["-t", "tmpfs", "tmpfs", at]);
    }
    const unmount = () => {
      execFileSync(darwin ? "hdiutil" : "umount", darwin ? ["detach", "-quiet", "-force", at] : [at]);
    };
    try {
      for (const name of readdirSync(at)) {
        rmSync(join(at, name), { recursive: true, force: true }); // the image's files from the row before
      }
    } catch (error) {
      unmount();
      throw error;
    }
    return unmount;
  }
}
