declare module "cjs-pkg-a" {
  export function getBasename(): string;
  export function getDirname(): string;
  export function add(a: number, b: number): number;
}

declare module "cjs-pkg-b" {
  export function resolveFromDir(filename: string): string;
  export function dirnameExists(): boolean;
  export function multiply(a: number, b: number): number;
}
