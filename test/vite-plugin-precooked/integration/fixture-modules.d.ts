declare module "@precooked-fixtures/throwing-pkg" {
  export function explode(): never;
}

declare module "@precooked-fixtures/ts-throwing-pkg" {
  export interface ExplodeOptions {
    message?: string;
    code?: number;
  }

  export function tsExplode(options?: ExplodeOptions): never;
}
