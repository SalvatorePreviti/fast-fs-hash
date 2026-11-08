import { state } from "deep-lib";
import { expect, test, vi } from "vitest";

vi.mock("../node_modules/deep-lib/src/state.mjs", () => ({ state: { marker: "mocked" } }));

/**
 * This project aliases `deep-lib` back to its own source, the way a package tests its internals: the
 * barrel and the module it re-exports load as source, so a mock of the module reaches the barrel.
 */
test("a mock of a module inside the aliased package reaches its barrel", () => {
  expect(state.marker).toBe("mocked");
});
