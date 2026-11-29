const MIRRORED_PROPERTIES = [
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'letterSpacing',
  'lineHeight',
  'tabSize',
  'textIndent',
  'wordSpacing',
  'overflowWrap',
  'wordBreak',
] as const

/**
 * Distance from the top of a textarea's content to character `index`, with
 * soft-wrapped lines and padding counted: the text before it is laid out in a
 * hidden copy of the textarea of the same text width.
 */
export const measureTextareaOffsetTop = (
  textarea: HTMLTextAreaElement,
  value: string,
  index: number,
): number => {
  const style = window.getComputedStyle(textarea)
  const mirror = document.createElement('div')
  for (const property of MIRRORED_PROPERTIES) {
    mirror.style[property] = style[property]
  }
  Object.assign(mirror.style, {
    position: 'absolute',
    visibility: 'hidden',
    top: '0',
    left: '-9999px',
    height: 'auto',
    overflow: 'hidden',
    borderStyle: 'solid',
    boxSizing: 'border-box',
    // the textarea's own width less its scrollbar: clientWidth has the padding, clientLeft the border
    width: `${textarea.clientWidth + textarea.clientLeft * 2}px`,
    // a textarea wraps like pre-wrap unless styled otherwise
    whiteSpace: style.whiteSpace === 'normal' ? 'pre-wrap' : style.whiteSpace,
  })
  mirror.textContent = value.slice(0, index)
  const marker = document.createElement('span')
  marker.textContent = '\u200b'
  // an inline-block spans its whole line box, so its top is the top of the row
  marker.style.display = 'inline-block'
  mirror.appendChild(marker)
  document.body.appendChild(mirror)
  const top = marker.offsetTop
  mirror.remove()
  return top
}
