import type { CSSProperties } from "react";
import {
  cueDotStates,
  lineProgress,
  lineScrollProgress,
  type KaraokeLine as KaraokeLineModel,
  type KaraokeRole,
} from "@/api/karaoke/data";
import KaraokeCue from "./KaraokeCue";
import { karaokeLineStyle } from "./styles";

export interface KaraokeLineProps {
  readonly line: KaraokeLineModel;
  /** Where the line stands: current, its preview, or the one it replaced. */
  readonly role: KaraokeRole;
  /** The media time to draw the line at, in seconds. */
  readonly time: number;
  /** How long the line has been in its role, in seconds. */
  readonly since?: number;
  /** Stable row: 0 upper, 1 lower. Assigned from lyric index in two-row mode. */
  readonly row?: 0 | 1;
  /** Seconds one solid-hollow breath of the cue's last dot takes. */
  readonly blinkPeriod?: number;
}

/**
 * One lyric line: its characters, each filled as far as the coloring has
 * reached at `time`, and the start cue when the line has one.
 *
 * Pure: the same props always render the same DOM. Every character is an
 * inline-block carrying `--karaoke-p`, the share of its own width that is
 * colored — a continuous value, so a character can be 37% colored as
 * readily as half. A partial character also gets a narrow fill feather;
 * empty and complete characters have a zero-width feather to avoid leakage.
 */
export default function KaraokeLine({
  line,
  role,
  time,
  since = 0,
  row = role === "next" ? 1 : 0,
  blinkPeriod,
}: KaraokeLineProps) {
  const progress = lineProgress(line, time);
  const dots = cueDotStates(line, time, blinkPeriod);
  // Only the current line advances. A leaving line freezes at the handoff;
  // a preview has not started and never scrolls on the wall clock.
  const scrollTime = role === "previous" ? time - since : time;
  const scroll = role === "next" ? 0 : lineScrollProgress(line, scrollTime);
  return (
    <span
      data-karaoke-line=""
      data-line-id={line.id}
      data-role={role}
      data-karaoke-row={row}
      style={karaokeLineStyle(role, since, row)}
    >
      {/* The text box: the overlay's one solid part, and its drag handle. */}
      <span data-karaoke-ink="">
        <span
          aria-hidden="true"
          data-karaoke-text=""
          style={{ "--karaoke-scroll": scroll.toFixed(5) } as CSSProperties}
        >
          {dots !== null && <KaraokeCue states={dots} />}
          {line.graphemes.map((grapheme, i) => {
            const fill = progress - i;
            const percent = fill <= 0 ? 0 : fill >= 1 ? 100 : fill * 100;
            const partial = percent > 0 && percent < 100;
            return (
              <span
                key={i}
                data-karaoke-ch=""
                data-text={grapheme}
                style={
                  {
                    "--karaoke-p": `${percent.toFixed(2)}%`,
                    "--karaoke-feather": partial
                      ? "var(--karaoke-fill-softness)"
                      : "0px",
                  } as CSSProperties
                }
              >
                {grapheme}
              </span>
            );
          })}
        </span>
      </span>
    </span>
  );
}
