import { differenceInHours, format, formatISO, isAfter, isBefore, isSameDay } from "date-fns";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";

test("multi-11 exercises both bundles", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  differenceInHours(d2, d1);
  format(d1, "yyyy-MM-dd");
  formatISO(d1);
  isAfter(d2, d1);
  isBefore(d2, d1);
  isSameDay(d1, d2);
  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");
  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");
});
