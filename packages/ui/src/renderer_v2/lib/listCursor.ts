import React from "react";

/**
 * The highlighted entry of a list that is operated from a text field: the field keeps the focus, the arrows move the
 * cursor, Enter takes the entry it is on.
 */
export interface ListCursor {
  key: string;
  /** Where the entry was, to know what took its place once it is gone. */
  index: number;
}

/**
 * The cursor in the list as it is now. It stays on its entry while others come, go and move; when its own entry goes
 * (a tab closed, a chat deleted), it is on the one that took its place, or the last one.
 */
export const placeListCursor = (
  keys: readonly string[],
  cursor: ListCursor | null,
): ListCursor | null => {
  if (!cursor || keys.length === 0) return null;
  const index = keys.indexOf(cursor.key);
  if (index >= 0) return { key: cursor.key, index };
  const next = Math.min(cursor.index, keys.length - 1);
  return { key: keys[next], index: next };
};

/** One step of the arrows. From no entry, Down goes to the first one and Up to the last; the ends do not wrap. */
export const moveListCursor = (
  keys: readonly string[],
  cursor: ListCursor | null,
  step: number,
): ListCursor | null => {
  if (keys.length === 0) return null;
  const from = cursor ? cursor.index : step > 0 ? -1 : keys.length;
  const index = Math.max(0, Math.min(keys.length - 1, from + step));
  return { key: keys[index], index };
};

export interface ListCursorControls {
  cursor: ListCursor | null;
  set: (key: string | null) => void;
  move: (step: number) => void;
}

/**
 * Keeps the cursor of a list. `query` is what the list is filtered by: a new one puts the cursor on the first result,
 * so that Enter takes the best match, and an empty one leaves the list without a cursor until an arrow is pressed.
 */
export const useListCursor = (
  keys: readonly string[],
  query: string,
): ListCursorControls => {
  const [state, setState] = React.useState<{
    query: string;
    cursor: ListCursor | null;
  }>({ query, cursor: null });
  // a cursor of another query is not this list's
  const first = query && keys.length > 0 ? { key: keys[0], index: 0 } : null;
  const cursor =
    state.query === query && state.cursor
      ? placeListCursor(keys, state.cursor)
      : first;

  // remembered with the place its entry has now: that is the place looked at once the entry goes
  React.useEffect(() => {
    setState((current) =>
      current.query === query &&
      current.cursor?.key === cursor?.key &&
      current.cursor?.index === cursor?.index
        ? current
        : { query, cursor },
    );
  }, [query, cursor?.key, cursor?.index]);

  return {
    cursor,
    set: (key) => {
      const index = key === null ? -1 : keys.indexOf(key);
      setState({
        query,
        cursor: key !== null && index >= 0 ? { key, index } : null,
      });
    },
    move: (step) =>
      setState({ query, cursor: moveListCursor(keys, cursor, step) }),
  };
};
