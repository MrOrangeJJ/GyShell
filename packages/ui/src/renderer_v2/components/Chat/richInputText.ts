/** The caret holder of the composer: a character without width beside a mention. */
export const CARET_MARKER = "\uFEFF";
const MARKERS = new RegExp(CARET_MARKER, "g");

const isBlock = (element: Element): boolean =>
  !/^(inline|contents|none)/.test(window.getComputedStyle(element).display);

/**
 * The text of an editable element as the lines a user sees in it (`white-space: pre-wrap`): what is written there may
 * be text with line feeds, `<br>`s and blocks in any mixture, as pasting, typing and undoing leave it. A line ends at a
 * line feed, a `<br>`, and at both edges of a block; a line that ended is followed by another one only when there is
 * something in it (`<div><br></div>` is one empty line, and the `<br>` at the end of a block shows nothing).
 *
 * `readToken` gives the text a mention stands for, undefined for any other element. Lines without text around the
 * message, and white space at its end, are left out; the first line keeps its indentation.
 */
export const readEditorText = (
  editor: Element,
  readToken: (element: HTMLElement) => string | undefined,
): string => {
  const lines: string[] = [];
  let line: string | null = null;
  const endLine = (isBreak: boolean) => {
    if (line !== null || isBreak) lines.push(line ?? "");
    line = null;
  };
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (!text) return;
      text.split(/\r\n?|\n/).forEach((part, index) => {
        if (index > 0) endLine(true);
        // a marker alone still shows a line
        if (part) {
          line =
            (line ?? "") +
            part.replace(/\u00A0/g, " ").replace(MARKERS, "");
        }
      });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const token = readToken(node);
    if (token !== undefined) {
      line = (line ?? "") + token;
      return;
    }
    if (node.tagName === "BR") {
      endLine(true);
      return;
    }
    const block = isBlock(node);
    if (block) endLine(false);
    node.childNodes.forEach(visit);
    if (block) endLine(false);
  };
  editor.childNodes.forEach(visit);
  endLine(false);
  return lines
    .join("\n")
    .replace(/^(?:[^\S\n]*\n)+/, "")
    .trimEnd();
};
