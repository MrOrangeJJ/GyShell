import { CHAT_SEARCH_BLOCK_TAGS, findChatTextMatches } from "@gyshell/shared";

interface TextPiece {
  node: Text;
  offset: number;
  sourceLength: number;
  text: string;
  end: number;
}

/** Find in the same visible text runs as the history index, but keep the DOM
 * endpoints. A match can span a link, emphasis or a mention without replacing
 * React's nodes (or disturbing selection, copy, click and row measurement). */
export function findChatRanges(
  body: HTMLElement,
  query: string,
  limit: number,
): Range[] {
  if (!query || limit <= 0) return [];
  const ranges: Range[] = [];
  let pieces: TextPiece[] = [];
  let length = 0;
  let endsWithCollapsedSpace = false;

  function flush() {
    if (pieces.length) {
      const text = pieces.map((p) => p.text).join("");
      let i = 0;
      for (const hit of findChatTextMatches(
        text,
        query,
        limit - ranges.length,
      )) {
        while (pieces[i].end <= hit.start) i++;
        const start = pieces[i];
        const range = body.ownerDocument.createRange();
        range.setStart(
          start.node,
          start.offset + hit.start - (start.end - start.text.length),
        );
        while (pieces[i].end < hit.end) i++;
        const end = pieces[i];
        range.setEnd(
          end.node,
          end.offset + end.sourceLength - (end.end - hit.end),
        );
        ranges.push(range);
      }
    }
    pieces = [];
    length = 0;
    endsWithCollapsedSpace = false;
  }

  function append(node: Text, preserve: boolean) {
    const value = node.data;
    if (!value) return;
    const add = (offset: number, sourceLength: number, text: string) => {
      if (!text) return;
      length += text.length;
      pieces.push({ node, offset, sourceLength, text, end: length });
    };
    if (preserve) {
      add(0, value.length, value);
      endsWithCollapsedSpace = false;
      return;
    }
    let cursor = 0;
    for (const match of value.matchAll(/[\t\r\n\f ]+/g)) {
      const i = match.index!;
      // Ordinary single spaces need no offset translation.
      if (match[0] === " " && (i !== 0 || !endsWithCollapsedSpace)) continue;
      add(cursor, i - cursor, value.slice(cursor, i));
      if (i !== 0 || !endsWithCollapsedSpace) add(i, match[0].length, " ");
      cursor = i + match[0].length;
    }
    add(cursor, value.length - cursor, value.slice(cursor));
    endsWithCollapsedSpace = /[\t\r\n\f ]$/.test(value);
  }

  function visit(node: Node, preserve: boolean) {
    if (ranges.length >= limit) return;
    if (node instanceof Text) return append(node, preserve);
    if (!(node instanceof Element)) return;
    if (node.matches("img, br, hr, .chat-image, .chat-image-placeholder"))
      return flush();
    if (
      node.matches(
        "svg, button, input, .markdown-pre-toolbar, .sr-only, [data-footnote-backref], [aria-hidden=true]",
      )
    )
      return;
    const tag = node.localName;
    const block = CHAT_SEARCH_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.childNodes)
      visit(child, preserve || tag === "pre" || tag === "code");
    if (block) flush();
  }
  visit(body, body.classList.contains("plain-text"));
  flush();
  return ranges;
}

/** Reveal just this glyph range. Native Element.scrollIntoView would target
 * the whole message/code block and could move other panes of a split layout. */
export function revealChatRange(viewport: HTMLElement, range: Range): boolean {
  if (!viewport.contains(range.startContainer)) return false;
  let rect = range.getClientRects()[0];
  if (!rect) return false;
  for (
    let el = range.startContainer.parentElement;
    el && el !== viewport;
    el = el.parentElement
  ) {
    if (
      el.scrollWidth <= el.clientWidth ||
      !/auto|scroll/.test(getComputedStyle(el).overflowX)
    )
      continue;
    const left = el.getBoundingClientRect().left + el.clientLeft;
    if (rect.left < left || rect.right > left + el.clientWidth) {
      el.scrollLeft +=
        rect.left - left - Math.max(0, (el.clientWidth - rect.width) / 2);
      rect = range.getClientRects()[0];
    }
  }
  const top = viewport.getBoundingClientRect().top + viewport.clientTop;
  if (rect.top < top || rect.bottom > top + viewport.clientHeight) {
    viewport.scrollTop +=
      rect.top - top - (viewport.clientHeight - rect.height) / 2;
  }
  // Measured heights may not have reached the virtual list yet. In that case
  // the browser clamps scrollTop; retry when the virtual layout commits.
  const final = range.getClientRects()[0];
  return (
    !!final && final.bottom > top && final.top < top + viewport.clientHeight
  );
}
