import { createRequire as require } from "node:module";

export const ownImport = typeof require(import.meta.url) === "function";
