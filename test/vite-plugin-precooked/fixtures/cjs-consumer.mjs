// CJS packages typically expose their surface via `module.exports = ...`,
// which rolldown's CJS-to-ESM converter exposes as the `default` export.
import * as cjsPkg from "@precooked-fixtures/cjs-pkg";

const m = cjsPkg.default ?? cjsPkg;

export const result = {
  joined: m.joined,
  helper: m.helper,
};
