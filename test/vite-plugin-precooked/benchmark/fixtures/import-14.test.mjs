import { isValid, isWeekend, parse, parseISO, startOfDay, startOfHour } from "date-fns";
import { expect, test } from "vitest";

test("file-14 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  isValid(d1);
  isWeekend(d1);
  parse("2024-01-01", "yyyy-MM-dd", new Date());
  parseISO("2024-01-01");
  startOfDay(d1);
  startOfHour(d1);
  expect(true).toBe(true);
});
