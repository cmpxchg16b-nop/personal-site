import { expect } from "vitest";

/**
 * A float a test expects, as a matcher: equal within half a nanosecond
 * (for seconds, positions and levels) rather than exactly. The values
 * under test are computed in floating point, where `0.1 + 0.2` is not
 * `0.3`; an exact comparison would make a test pass or fail on rounding.
 */
export const near = (value: number): unknown => expect.closeTo(value, 9);
