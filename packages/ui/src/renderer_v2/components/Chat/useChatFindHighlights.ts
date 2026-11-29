import { useLayoutEffect, useRef } from "react";
import { findChatRanges } from "./chatFindRanges";

// A document can contain several Chat panels. Each mounted row owns only its
// ranges, never the whole registry entry (closing one find bar leaves the others).
function paint(name: string, ranges: Range[], priority: number) {
  let highlight = CSS.highlights.get(name);
  if (!highlight) {
    highlight = new Highlight();
    highlight.priority = priority;
    CSS.highlights.set(name, highlight);
  }
  for (const range of ranges) highlight.add(range);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size) CSS.highlights.delete(name);
  };
}

export function useChatFindHighlights(
  content: string | undefined,
  query: string,
  count: number,
  occurrence: number,
  reportActive?: (range: Range | null) => void,
) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const ranges = useRef<Range[]>([]);
  useLayoutEffect(() => {
    if (!query || !count || !bodyRef.current) return;
    ranges.current = findChatRanges(bodyRef.current, query, count);
    const clear = paint("chat-find", ranges.current, 0);
    return () => {
      clear();
      ranges.current = [];
    };
  }, [content, query, count]);

  useLayoutEffect(() => {
    const range = ranges.current[occurrence];
    if (!range || !reportActive) return;
    const clear = paint("chat-find-active", [range], 1);
    reportActive(range);
    return () => {
      clear();
      reportActive(null);
    };
  }, [content, query, count, occurrence, reportActive]);
  return bodyRef;
}
