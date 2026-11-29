// Markup of a leaderboard row (styles/leaderboards.css): the game's box and rank field, the row's own parts
// (rank or image, a button or link over the whole row, name, points) and the selection brackets. The
// leaderboards, the players list and the events list draw their rows with it.

/** One row: an <article> with the given classes, its parts between the box and the selection brackets. */
export function rowMarkup(className: string, parts: string): string {
  return [
    `<article class="${className}" role="listitem">`,
    '<span class="lb-row-box" aria-hidden="true"></span>',
    '<span class="lb-rank-field" aria-hidden="true"></span>',
    parts,
    '<span class="lb-select" aria-hidden="true"><span></span></span>',
    "</article>",
  ].join("");
}
