// Grapheme-cluster segmentation shared by the model (anchor positions) and
// the renderer (one element per cluster), so "position 2.5" always means the
// same thing: halfway through the third cluster the user sees.

const segmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * Splits text into grapheme clusters: what a reader would call a character.
 * Combining marks, variation selectors and ZWJ emoji sequences stay attached
 * to their base; browsers without Intl.Segmenter fall back to code points.
 */
export function splitGraphemes(text: string): string[] {
  if (segmenter === null) return Array.from(text);
  const out: string[] = [];
  for (const { segment } of segmenter.segment(text)) out.push(segment);
  return out;
}
