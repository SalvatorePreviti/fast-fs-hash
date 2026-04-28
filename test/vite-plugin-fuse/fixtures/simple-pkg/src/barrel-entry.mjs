export class X {
  // biome-ignore lint/style/useConsistentMemberAccessibility: JS file cannot use access modifiers
  value = 42;
}

export function createX() {
  return new X();
}

export * as default from "./barrel-entry.mjs";
export * as custom from "./barrel-entry.mjs";
