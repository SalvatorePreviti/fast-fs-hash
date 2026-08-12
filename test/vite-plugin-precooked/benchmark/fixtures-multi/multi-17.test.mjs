import { addHours, addMinutes, addMonths, differenceInDays, differenceInHours, format } from "date-fns";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";

test("multi-17 exercises both bundles", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  addHours(d1, 3);
  addMinutes(d1, 3);
  addMonths(d1, 3);
  differenceInDays(d2, d1);
  differenceInHours(d2, d1);
  format(d1, "yyyy-MM-dd");
  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");
  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");
});
