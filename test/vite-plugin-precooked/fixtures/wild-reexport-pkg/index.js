// `export *` from an EXTERNAL package → a true wildcard (names unknown at build
// time), unlike an internal barrel. Plus a local named export whose slot used
// to leak into `import * as ns`.
export * from "date-fns";
export const localMarker = "local-value";
