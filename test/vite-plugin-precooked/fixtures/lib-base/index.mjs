export const Base = {
  tier: "base",
  features: ["alpha", "beta"],
};

export function makeBase() {
  return { ...Base };
}
