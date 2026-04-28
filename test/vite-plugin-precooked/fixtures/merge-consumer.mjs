import { makeBase } from "@precooked-fixtures/lib-base";
import { Base, Extended, makeBase as makeBaseViaExtended, makeExtended } from "@precooked-fixtures/lib-extended";

export const result = {
  fromBase: makeBase(),
  baseViaExtended: makeBaseViaExtended(),
  extended: makeExtended(),
  // Both reach the same Base; merging should not duplicate it.
  sharedTier: makeBase().tier === Base.tier,
  extendedTier: Extended.tier,
};
