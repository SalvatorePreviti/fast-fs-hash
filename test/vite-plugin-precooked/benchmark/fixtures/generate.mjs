// Run with: node test/vite-plugin-precooked/benchmark/fixtures/generate.mjs
//
// Regenerates the 20 .test.mjs files in this directory from a fixed function
// list, so the benchmark fixtures are deterministic and easy to refresh after
// a date-fns version bump.

import { writeFileSync } from "node:fs";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);

const FNS = [
  "add",
  "addDays",
  "addHours",
  "addMinutes",
  "addMonths",
  "addWeeks",
  "addYears",
  "differenceInDays",
  "differenceInHours",
  "differenceInMinutes",
  "differenceInMonths",
  "differenceInSeconds",
  "differenceInWeeks",
  "differenceInYears",
  "format",
  "formatDistance",
  "formatDistanceStrict",
  "formatDuration",
  "formatISO",
  "formatRFC3339",
  "isAfter",
  "isBefore",
  "isEqual",
  "isSameDay",
  "isSameMonth",
  "isSameYear",
  "isValid",
  "isWeekend",
  "parse",
  "parseISO",
  "startOfDay",
  "startOfHour",
  "startOfMonth",
  "startOfWeek",
  "startOfYear",
  "endOfDay",
  "endOfMonth",
  "endOfWeek",
  "endOfYear",
  "subDays",
  "subMonths",
  "subWeeks",
  "subYears",
  "getDate",
  "getDay",
  "getDayOfYear",
  "getHours",
  "getMinutes",
  "getMonth",
  "getYear",
  "setDate",
  "setMonth",
  "setYear",
  "lastDayOfMonth",
  "lastDayOfWeek",
  "lastDayOfYear",
  "min",
  "max",
];

const FILE_COUNT = 20;
const PER_FILE = 6;

for (let i = 0; i < FILE_COUNT; i++) {
  const picks = [];
  for (let j = 0; j < PER_FILE; j++) {
    picks.push(FNS[(i * PER_FILE + j) % FNS.length]);
  }
  // Sorted, as the formatter's import sorting would leave them.
  const sortedDateFns = [...picks].sort();
  const lines = [];
  lines.push(`import { ${sortedDateFns.join(", ")} } from "date-fns";`);
  lines.push(`import { expect, test } from "vitest";`);
  lines.push(``);
  lines.push(`test("file-${i.toString().padStart(2, "0")} exercises ${picks.length} date-fns functions", () => {`);
  lines.push(`  const d1 = new Date(2024, 0, 1);`);
  // Reference d2 once at the top so files whose picks happen to use only
  // d1 in their bodies don't trip a linter's no-unused-vars.
  lines.push(`  const d2 = new Date(2024, 5, 15);`);
  lines.push(`  void d2;`);
  for (const fn of picks) {
    // Lightweight smoke-call per function. We don't care about the result —
    // just that the function got loaded, parsed, and called once.
    if (fn.startsWith("difference") || fn === "isAfter" || fn === "isBefore" || fn === "isEqual") {
      lines.push(`  ${fn}(d2, d1);`);
    } else if (fn === "isSameDay" || fn === "isSameMonth" || fn === "isSameYear") {
      lines.push(`  ${fn}(d1, d2);`);
    } else if (fn === "isValid" || fn === "isWeekend") {
      lines.push(`  ${fn}(d1);`);
    } else if (fn === "format") {
      lines.push(`  ${fn}(d1, "yyyy-MM-dd");`);
    } else if (fn === "formatDistance" || fn === "formatDistanceStrict") {
      lines.push(`  ${fn}(d1, d2);`);
    } else if (fn === "formatDuration") {
      lines.push(`  ${fn}({ days: 5 });`);
    } else if (fn === "formatISO" || fn === "formatRFC3339") {
      lines.push(`  ${fn}(d1);`);
    } else if (fn === "parse") {
      lines.push(`  ${fn}("2024-01-01", "yyyy-MM-dd", new Date());`);
    } else if (fn === "parseISO") {
      lines.push(`  ${fn}("2024-01-01");`);
    } else if (fn === "add") {
      lines.push(`  ${fn}(d1, { days: 5 });`);
    } else if (
      fn === "addDays" ||
      fn === "addHours" ||
      fn === "addMinutes" ||
      fn === "addMonths" ||
      fn === "addWeeks" ||
      fn === "addYears" ||
      fn === "subDays" ||
      fn === "subMonths" ||
      fn === "subWeeks" ||
      fn === "subYears"
    ) {
      lines.push(`  ${fn}(d1, 3);`);
    } else if (fn === "setDate" || fn === "setMonth" || fn === "setYear") {
      lines.push(`  ${fn}(d1, 5);`);
    } else if (fn === "min" || fn === "max") {
      lines.push(`  ${fn}([d1, d2]);`);
    } else {
      // start*/end*/last*/get* — single Date argument
      lines.push(`  ${fn}(d1);`);
    }
  }
  lines.push(`  expect(true).toBe(true);`);
  lines.push(`});`);
  lines.push(``);

  const filename = `import-${i.toString().padStart(2, "0")}.test.mjs`;
  writeFileSync(path.join(HERE, filename), lines.join("\n"));
}

console.log(`generated ${FILE_COUNT} test files`);
