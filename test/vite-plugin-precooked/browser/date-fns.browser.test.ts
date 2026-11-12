import { addDays, format } from "date-fns";
import { expect, test } from "vite-plus/test";

// If the client branch were wrong, the proxy would import a `file://` URL the
// browser can't fetch, or the Node setup file would throw at load — either way
// this import fails. A passing import IS the black-box proof of browser mode.
test("precooked date-fns loads and runs in a real browser", () => {
  expect(format(addDays(new Date(2020, 0, 1), 5), "yyyy-MM-dd")).toBe("2020-01-06");
});
