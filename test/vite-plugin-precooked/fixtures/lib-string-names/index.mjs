// Mix of identifier and non-identifier (string-name) exports. Exercises
// the fallback-counter path in the slot generator.
const greeting = "hi";
const kebab = "kebab-value";
const spaced = "spaced-value";

export { greeting, kebab as "kebab-case", spaced as "name with space" };
