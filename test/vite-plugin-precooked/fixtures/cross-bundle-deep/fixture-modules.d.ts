// The fixture packages have no types of their own; `chain.spec.ts` is type-checked with the suite.
declare module "deep-lib" {
  export const state: { marker: string };
}

declare module "deep-lib/state" {
  export const state: { marker: string };
}

declare module "mid-lib" {
  export const MID_MARKER: string;
  export const midState: { marker: string };
}

declare module "mid-lib/consumer" {
  export const MID_MARKER: string;
  export const midState: { marker: string };
}
