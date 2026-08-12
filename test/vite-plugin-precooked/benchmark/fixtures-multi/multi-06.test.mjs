import { add, addDays, endOfDay, getDate, getMonth, subDays } from "date-fns";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";

test("multi-06 exercises both bundles", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  endOfDay(d1);
  subDays(d1, 3);
  getDate(d1);
  getMonth(d1);
  add(d1, { days: 5 });
  addDays(d1, 3);
  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");
  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");
});
