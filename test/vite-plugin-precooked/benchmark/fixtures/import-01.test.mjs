import {
  addYears,
  differenceInDays,
  differenceInHours,
  differenceInMinutes,
  differenceInMonths,
  differenceInSeconds,
} from "date-fns";
import { expect, test } from "vitest";

test("file-01 exercises 6 date-fns functions", () => {
  const d1 = new Date(2024, 0, 1);
  const d2 = new Date(2024, 5, 15);
  void d2;
  addYears(d1, 3);
  differenceInDays(d2, d1);
  differenceInHours(d2, d1);
  differenceInMinutes(d2, d1);
  differenceInMonths(d2, d1);
  differenceInSeconds(d2, d1);
  expect(true).toBe(true);
});
