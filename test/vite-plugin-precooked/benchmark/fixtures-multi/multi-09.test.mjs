import { endOfDay, getDate, getMonth, startOfDay, startOfMonth, subDays } from "date-fns";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";

test("multi-09 exercises both bundles", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  startOfDay(d1);
  startOfMonth(d1);
  endOfDay(d1);
  subDays(d1, 3);
  getDate(d1);
  getMonth(d1);
  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");
  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");
});
