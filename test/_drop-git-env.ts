/** Takes the GIT_* of the terminal or the hook that started the run from its processes: no test hangs on them, or
 *  writes to the repository they name. */
export default function setup(): void {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith("GIT_"))) {
    delete process.env[name];
  }
}
