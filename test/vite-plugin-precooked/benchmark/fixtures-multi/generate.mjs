// Run with: node test/vite-plugin-precooked/benchmark/fixtures-multi/generate.mjs
//
// Regenerates 20 .test.mjs files that each import a slice of date-fns AND
// a small jsdom usage. Designed to stress two precooked bundles in the
// same vitest run.

import { writeFileSync } from "node:fs";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);

const FNS = [
  "add",
  "addDays",
  "addHours",
  "addMinutes",
  "addMonths",
  "differenceInDays",
  "differenceInHours",
  "format",
  "formatISO",
  "isAfter",
  "isBefore",
  "isSameDay",
  "isValid",
  "parseISO",
  "startOfDay",
  "startOfMonth",
  "endOfDay",
  "subDays",
  "getDate",
  "getMonth",
];

const FILE_COUNT = 20;
const PER_FILE = 6;

for (let i = 0; i < FILE_COUNT; i++) {
  const picks = [];
  for (let j = 0; j < PER_FILE; j++) {
    picks.push(FNS[(i * PER_FILE + j) % FNS.length]);
  }
  const sortedDateFns = [...picks].sort();
  const lines = [];
  lines.push(`import { ${sortedDateFns.join(", ")} } from "date-fns";`);
  lines.push(`import { JSDOM } from "jsdom";`);
  lines.push(`import { expect, test } from "vitest";`);
  lines.push(``);
  lines.push(`test("multi-${i.toString().padStart(2, "0")} exercises both bundles", () => {`);
  lines.push(`  const d1 = new Date(2024, 0, 1);`);
  lines.push(`  const d2 = new Date(2024, 5, 15);`);
  lines.push(`  void d2;`);
  for (const fn of picks) {
    if (fn.startsWith("difference") || fn === "isAfter" || fn === "isBefore") {
      lines.push(`  ${fn}(d2, d1);`);
    } else if (fn === "isSameDay") {
      lines.push(`  ${fn}(d1, d2);`);
    } else if (fn === "isValid") {
      lines.push(`  ${fn}(d1);`);
    } else if (fn === "format") {
      lines.push(`  ${fn}(d1, "yyyy-MM-dd");`);
    } else if (fn === "formatISO") {
      lines.push(`  ${fn}(d1);`);
    } else if (fn === "parseISO") {
      lines.push(`  ${fn}("2024-01-01");`);
    } else if (fn === "add") {
      lines.push(`  ${fn}(d1, { days: 5 });`);
    } else if (fn === "addDays" || fn === "addHours" || fn === "addMinutes" || fn === "addMonths" || fn === "subDays") {
      lines.push(`  ${fn}(d1, 3);`);
    } else {
      lines.push(`  ${fn}(d1);`);
    }
  }
  // jsdom usage — create a small DOM and read one property so the import
  // can't be dead-code-eliminated. JSDOM construction is the dominant cost
  // we're measuring (each isolated worker re-evaluates jsdom otherwise).
  lines.push(`  const dom = new JSDOM("<!DOCTYPE html><p>Hello</p>");`);
  lines.push(`  expect(dom.window.document.querySelector("p")?.textContent).toBe("Hello");`);
  lines.push(`});`);
  lines.push(``);

  const filename = `multi-${i.toString().padStart(2, "0")}.test.mjs`;
  writeFileSync(path.join(HERE, filename), lines.join("\n"));
}

console.log(`generated ${FILE_COUNT} multi-bundle test files`);
