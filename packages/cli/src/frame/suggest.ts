/** Edit distance that counts two swapped letters as one mistake. */
const distance = (left: string, right: string): number => {
  const rows = Array.from({ length: left.length + 1 }, (_, row) =>
    Array.from({ length: right.length + 1 }, (_, column) =>
      row === 0 ? column : column === 0 ? row : 0,
    ),
  );
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const same = left[row - 1] === right[column - 1];
      rows[row][column] = Math.min(
        rows[row - 1][column] + 1,
        rows[row][column - 1] + 1,
        rows[row - 1][column - 1] + (same ? 0 : 1),
      );
      if (
        row > 1 &&
        column > 1 &&
        left[row - 1] === right[column - 2] &&
        left[row - 2] === right[column - 1]
      ) {
        rows[row][column] = Math.min(
          rows[row][column],
          rows[row - 2][column - 2] + 1,
        );
      }
    }
  }
  return rows[left.length][right.length];
};

/** The candidate a word was probably meant to be, or undefined when none is close. */
export const nearest = (
  word: string,
  candidates: readonly string[],
): string | undefined => {
  const lower = word.toLowerCase();
  const ranked = candidates
    .map((candidate) => ({
      candidate,
      score: distance(lower, candidate.toLowerCase()),
    }))
    .sort((left, right) => left.score - right.score);
  const best = ranked[0];
  return best && best.score <= Math.max(1, Math.floor(word.length / 3))
    ? best.candidate
    : undefined;
};
