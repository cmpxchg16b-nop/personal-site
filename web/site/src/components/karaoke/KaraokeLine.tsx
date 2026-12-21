import type { CSSProperties, ReactNode } from "react";
import {
  cueDotStates,
  lineProgress,
  type KaraokeLine as KaraokeLineModel,
  type KaraokeRole,
} from "@/api/karaoke/data";
import KaraokeCue from "./KaraokeCue";

export interface KaraokeLineProps {
  readonly line: KaraokeLineModel;
  /** Where the line stands: current, its preview, or the one it replaced. */
  readonly role: KaraokeRole;
  /** The media time to draw the line at, in seconds. */
  readonly time: number;
  /** How long the line has been in its role, in seconds. */
  readonly since?: number;
  /** Seconds one solid-hollow breath of the cue's last dot takes. */
  readonly blinkPeriod?: number;
  /** Controls to place on the corner of the text (the overlay's lock and reset). */
  readonly control?: ReactNode;
}

/**
 * One lyric line: its characters, each filled as far as the coloring has
 * reached at `time`, and the start cue when the line has one.
 *
 * Pure: the same props always render the same DOM. Every character is an
 * inline-block carrying `--karaoke-p`, the share of its own width that is
 * colored — a continuous value, so a character can be 37% colored as
 * readily as half.
 */
export default function KaraokeLine({
  line,
  role,
  time,
  since = 0,
  blinkPeriod,
  control,
}: KaraokeLineProps) {
  const progress = lineProgress(line, time);
  const dots = cueDotStates(line, time, blinkPeriod);
  return (
    <span
      data-karaoke-line=""
      data-line-id={line.id}
      data-role={role}
      style={{ "--karaoke-since": since.toFixed(3) } as CSSProperties}
    >
      {/* The line's text once, for assistive technology; the layers that
          draw it are decoration. */}
      <span data-karaoke-sr="">{line.text}</span>
      {/* The text box: the overlay's one solid part, and its drag handle. */}
      <span data-karaoke-ink="">
        <span aria-hidden="true">
          {dots !== null && <KaraokeCue states={dots} />}
          {line.graphemes.map((grapheme, i) => {
            const fill = progress - i;
            const percent = fill <= 0 ? 0 : fill >= 1 ? 100 : fill * 100;
            return (
              <span
                key={i}
                data-karaoke-ch=""
                data-text={grapheme}
                style={
                  { "--karaoke-p": `${percent.toFixed(2)}%` } as CSSProperties
                }
              >
                {grapheme}
              </span>
            );
          })}
        </span>
        {control}
      </span>
    </span>
  );
}
