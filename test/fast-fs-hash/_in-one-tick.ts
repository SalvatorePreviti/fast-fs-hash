/** How often a file is written again as soon as it is read, for two writes to fall in one tick of the clock that times
 *  them: 1 to 10 ms on Linux before 6.13, 15.6 ms on Windows. APFS's has none. */
export const IN_ONE_TICK = process.platform === "darwin" ? 2 : 30;
