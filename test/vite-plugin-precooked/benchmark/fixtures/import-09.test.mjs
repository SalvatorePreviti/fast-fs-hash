import { add, addDays, lastDayOfWeek, lastDayOfYear, max, min } from "date-fns";
import { expect, test } from "vitest";

test("file-09 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  lastDayOfWeek(d1);
  lastDayOfYear(d1);
  min([d1, d2]);
  max([d1, d2]);
  add(d1, { days: 5 });
  addDays(d1, 3);
  expect(true).toBe(true);
});
