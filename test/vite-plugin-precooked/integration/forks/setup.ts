/** Precooked setup file: its only job is to be observable from the test, proving the stub ran. */
(globalThis as Record<string, unknown>).__forksSetupRan = true;
