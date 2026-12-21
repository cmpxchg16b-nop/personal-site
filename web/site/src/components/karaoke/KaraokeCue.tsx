import type { CSSProperties } from "react";
import type { CueDotState } from "@/api/karaoke/data";

/**
 * The start cue: three dots, left to right. A dot's ring is always there
 * while the dot is visible; `--karaoke-f` fills its center, so 1 is a solid
 * dot and 0 a hollow ring, and `--karaoke-o` fades the whole dot out. The
 * dots keep their space once gone, so the text beside them never shifts.
 *
 * Pure: what the dots look like is decided by `states` alone.
 */
export default function KaraokeCue({
  states,
}: {
  readonly states: readonly CueDotState[];
}) {
  return (
    <span data-karaoke-cue="" aria-hidden="true">
      {states.map((state, i) => (
        <span
          key={i}
          data-karaoke-dot=""
          style={
            {
              "--karaoke-o": state.opacity.toFixed(3),
              "--karaoke-f": state.fill.toFixed(3),
            } as CSSProperties
          }
        />
      ))}
    </span>
  );
}
