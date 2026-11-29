/** Copies a displayed image (any decodable type) to the clipboard as PNG. */
export async function copyImageToClipboard(src: string): Promise<boolean> {
  try {
    const image = new Image()
    image.src = src
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')
    if (!context) return false
    context.drawImage(image, 0, 0)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) return false
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    return true
  } catch {
    return false
  }
}

const IMAGE_EXTENSIONS_BY_MIME_TYPE: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
}

/** `avatar` (from a web address like `/avatar?s=64`) saved as `avatar.png`; a name with an extension is kept. */
export const withImageExtension = (fileName: string, mimeType: string): string => {
  if (/\.[a-z0-9]{1,5}$/i.test(fileName)) return fileName
  const extension = IMAGE_EXTENSIONS_BY_MIME_TYPE[mimeType.toLowerCase()]
  return extension ? `${fileName}${extension}` : fileName
}

/** Downloads a blob: image; Electron asks where to save it. */
export function saveImageAs(src: string, fileName: string): void {
  const anchor = document.createElement('a')
  anchor.href = src
  anchor.download = fileName
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}
