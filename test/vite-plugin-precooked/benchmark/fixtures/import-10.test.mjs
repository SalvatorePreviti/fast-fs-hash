import { addHours, addMinutes, addMonths, addWeeks, addYears, differenceInDays } from "date-fns";
import { expect, test } from "vitest";

test("file-10 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  addHours(d1, 3);
  addMinutes(d1, 3);
  addMonths(d1, 3);
  addWeeks(d1, 3);
  addYears(d1, 3);
  differenceInDays(d2, d1);
  expect(true).toBe(true);
});
