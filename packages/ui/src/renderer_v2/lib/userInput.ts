export interface InputImageAttachment {
  attachmentId?: string
  fileName?: string
  mimeType?: string
  sizeBytes?: number
  sha256?: string
  previewDataUrl?: string
  status?: 'ready' | 'missing'
}

export interface ComposerImageAttachment extends InputImageAttachment {
  id: string
  /** The image itself, until it is stored for sending. */
  localFile?: File
  /** The same content at hand, for a draft that leaves in the moment its window closes. */
  bytes?: Uint8Array
  /** While the image is read. Resolves with the image as it is then, readable or not. */
  reading?: Promise<ComposerImageAttachment>
  /** Why the image could not be read. */
  unreadable?: string
}

/** An image of a message that is not sent yet: stored already, or with its content. */
export type UnsentImage = InputImageAttachment & Pick<ComposerImageAttachment, 'localFile' | 'bytes'>

/** Where an image to attach comes from. */
export interface ImageSource {
  fileName: string
  mimeType?: string
  read: () => Promise<Blob>
}

export interface UserInputPayload {
  text: string
  images?: InputImageAttachment[]
}

/**
 * Images as a composer shows them. One that is neither stored nor a local file is left out: there is nothing to send.
 */
export const toComposerImages = (
  images: readonly (UnsentImage & { id?: string })[]
): ComposerImageAttachment[] =>
  images.flatMap((image) => {
    const attachmentId = String(image.attachmentId || '').trim()
    const { bytes } = image
    const localFile =
      image.localFile instanceof File
        ? image.localFile
        : bytes
          ? new File([bytes as BlobPart], image.fileName || 'image', { type: image.mimeType })
          : undefined
    if (!attachmentId && !localFile) return []
    const previewDataUrl = String(image.previewDataUrl || '').trim()
    return [
      {
        id: image.id || createComposerImageId(),
        ...(attachmentId ? { attachmentId } : {}),
        fileName: image.fileName || localFile?.name.trim() || `image-${attachmentId || 'local'}`,
        mimeType: image.mimeType || localFile?.type || undefined,
        sizeBytes: image.sizeBytes ?? localFile?.size,
        sha256: image.sha256,
        ...(previewDataUrl ? { previewDataUrl } : {}),
        status: image.status,
        ...(localFile ? { localFile } : {}),
        ...(bytes ? { bytes } : {})
      }
    ]
  })

/** Images as they are sent or queued. */
export const toInputImages = (
  images: readonly ComposerImageAttachment[]
): UnsentImage[] =>
  images.map(({ id: _id, reading: _reading, unreadable: _unreadable, ...image }) => image)

/**
 * An image a user attaches. It is read into memory at once: what is sent, or moves to another window, is what was
 * attached, whatever happens to its file.
 */
export const readComposerImage = (source: ImageSource): ComposerImageAttachment => {
  const image = { id: createComposerImageId(), fileName: source.fileName, mimeType: source.mimeType }
  const read = async (): Promise<ComposerImageAttachment> => {
    try {
      const blob = await source.read()
      const mimeType = image.mimeType || blob.type || undefined
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const localFile = new File([bytes], image.fileName, { type: mimeType })
      // an image that cannot be shown may still be one the backend can store: that is found out when it is sent
      const previewDataUrl = await createImagePreviewDataUrl(localFile).catch(() => '')
      return {
        ...image,
        mimeType,
        sizeBytes: bytes.byteLength,
        localFile,
        bytes,
        ...(previewDataUrl ? { previewDataUrl } : {})
      }
    } catch (error) {
      return { ...image, unreadable: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ...image, reading: read() }
}

const createComposerImageId = (): string =>
  `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp'
])

const SUPPORTED_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp']

interface ClipboardItemLike {
  kind?: string
  type?: string
  getAsFile?: () => File | null
}

interface ClipboardDataLike {
  items?: ArrayLike<ClipboardItemLike> | null
  files?: ArrayLike<File> | null
}

export type RichInputClipboardPaste =
  | { kind: 'imageFiles'; files: File[] }
  | { kind: 'text'; text: string }

interface RichInputClipboardDataLike extends ClipboardDataLike {
  getData?: (format: string) => string
}

const toArray = <T>(input: ArrayLike<T> | null | undefined): T[] => {
  if (!input) return []
  return Array.from(input)
}

export const isRecognizedImageFile = (file: Pick<File, 'type' | 'name'>): boolean => {
  const type = String(file.type || '').toLowerCase()
  if (SUPPORTED_IMAGE_MIME_TYPES.has(type)) return true
  const name = String(file.name || '').toLowerCase()
  return SUPPORTED_IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext))
}

export const extractClipboardImageFiles = (clipboard: ClipboardDataLike | null | undefined): File[] => {
  if (!clipboard) return []
  const fromItems = toArray(clipboard.items)
    .map((item) => {
      if (!item || item.kind !== 'file' || typeof item.getAsFile !== 'function') return null
      return item.getAsFile()
    })
    .filter((file): file is File => !!file && isRecognizedImageFile(file))

  if (fromItems.length > 0) {
    return fromItems
  }

  return toArray(clipboard.files).filter((file) => !!file && isRecognizedImageFile(file))
}

/** Line ends as the composer has them: the CR of a Windows line end would hide the empty lines of the text. */
export const normalizePastedText = (text: string): string => text.replace(/\r\n?/g, '\n')

export const resolveRichInputClipboardPaste = (
  clipboard: RichInputClipboardDataLike | null | undefined
): RichInputClipboardPaste => {
  const imageFiles = extractClipboardImageFiles(clipboard)
  if (imageFiles.length > 0) {
    return { kind: 'imageFiles', files: imageFiles }
  }

  const text = typeof clipboard?.getData === 'function' ? clipboard.getData('text/plain') : ''
  return { kind: 'text', text: normalizePastedText(text) }
}

export const readFileAsDataUrl = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Failed to read image file.'))
    reader.onload = () => resolve(String(reader.result || ''))
    reader.readAsDataURL(file)
  })

export const createImagePreviewDataUrl = async (file: File, maxEdge = 256): Promise<string> => {
  const objectUrl = URL.createObjectURL(file)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('Failed to decode image file.'))
      img.src = objectUrl
    })

    const longest = Math.max(image.width, image.height, 1)
    const scale = Math.min(1, maxEdge / longest)
    const width = Math.max(1, Math.round(image.width * scale))
    const height = Math.max(1, Math.round(image.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) {
      return await readFileAsDataUrl(file)
    }
    context.drawImage(image, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', 0.82)
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
