import * as ns from "@precooked-fixtures/wild-reexport-pkg";

export const namespaceKeys = Object.keys(ns);
export const leakedSlots = namespaceKeys.filter((k) => k.startsWith("__precooked_"));
export const forwardedExternal = typeof ns.format === "function";
export const localExport = ns.localMarker;
