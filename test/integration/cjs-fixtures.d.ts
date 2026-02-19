declare module "cjs-pkg-a" {
  export function getBasename(): string;
  export function getDirname(): string;
  export function add(a: number, b: number): number;
  export function throwTestError(msg?: string): never;
  export function getSubDirname(): string;
  export function getSubBasename(): string;
  export function resolveFromSub(filename: string): string;
  const _default: {
    getBasename: typeof getBasename;
    getDirname: typeof getDirname;
    add: typeof add;
    throwTestError: typeof throwTestError;
    getSubDirname: typeof getSubDirname;
    getSubBasename: typeof getSubBasename;
    resolveFromSub: typeof resolveFromSub;
  };
  export default _default;
}

declare module "esm-meta-pkg" {
  export function getMetaUrl(): string;
  export function getDirname(): string;
  export function getFilename(): string;
  export function getBasename(): string;
  export function add(a: number, b: number): number;
  export function getSubMetaUrl(): string;
  export function getSubDirname(): string;
  export function getSubFilename(): string;
  export function resolveFromSub(filename: string): string;
}

declare module "cjs-pkg-b" {
  export function resolveFromDir(filename: string): string;
  export function dirnameExists(): boolean;
  export function multiply(a: number, b: number): number;
  const _default: {
    resolveFromDir: typeof resolveFromDir;
    dirnameExists: typeof dirnameExists;
    multiply: typeof multiply;
  };
  export default _default;
}
