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
  export function getImportMetaDirname(): string;
  export function getImportMetaFilename(): string;
  export function getImportMetaResolve(specifier: string): string;
  export function getImportMetaObject(): ImportMeta;
  export function throwTestError(msg?: string): never;
  export function getDirname(): string;
  export function getFilename(): string;
  export function getBasename(): string;
  export function add(a: number, b: number): number;
  export function getSubMetaUrl(): string;
  export function getSubDirname(): string;
  export function getSubFilename(): string;
  export function getSubImportMetaDirname(): string;
  export function getSubImportMetaFilename(): string;
  export function throwSubTestError(msg?: string): never;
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

declare module "ts-pkg" {
  export interface Point {
    readonly x: number;
    readonly y: number;
  }
  export interface DistanceResult<T extends Point = Point> {
    readonly from: T;
    readonly to: T;
    readonly distance: number;
  }
  export interface DistanceOptions {
    readonly label?: string;
    readonly squared?: boolean;
  }
  export function createPoint(x: number, y: number): Point;
  export function distance(a: Point, b: Point, options?: DistanceOptions): DistanceResult;
  export function throwSubGeometryError(msg?: string): never;
  export function getTsDirname(): string;
  export function getTsFilename(): string;
  export function throwTsError(msg?: string): never;
}
