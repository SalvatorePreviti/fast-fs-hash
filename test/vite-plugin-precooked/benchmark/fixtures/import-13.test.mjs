import { isAfter, isBefore, isEqual, isSameDay, isSameMonth, isSameYear } from "date-fns";
import { expect, test } from "vitest";

test("file-13 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  isAfter(d2, d1);
  isBefore(d2, d1);
  isEqual(d2, d1);
  isSameDay(d1, d2);
  isSameMonth(d1, d2);
  isSameYear(d1, d2);
  expect(true).toBe(true);
});
