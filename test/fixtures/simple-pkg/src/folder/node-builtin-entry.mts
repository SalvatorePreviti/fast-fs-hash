import { join } from "node:path";
export function buildPath(...segments: string[]): string {
  return join(...segments);
}
