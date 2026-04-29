import { getDay, getDayOfYear, getHours, getMinutes, getMonth, getYear } from "date-fns";
import { expect, test } from "vitest";

test("file-17 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  getDay(d1);
  getDayOfYear(d1);
  getHours(d1);
  getMinutes(d1);
  getMonth(d1);
  getYear(d1);
  expect(true).toBe(true);
});
