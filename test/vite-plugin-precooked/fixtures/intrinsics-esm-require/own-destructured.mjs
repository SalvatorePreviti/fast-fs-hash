import * as nodeModule from "node:module";

const { createRequire: require } = nodeModule;

export const ownDestructured = typeof require(import.meta.url) === "function";
