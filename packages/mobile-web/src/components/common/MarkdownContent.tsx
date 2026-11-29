import React from 'react'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { parseChatLinkTarget, type ChatLinkTarget } from '@gyshell/shared'
import { useMobileI18n } from '../../i18n/provider'
import { MobileMarkdownServicesContext } from './markdownServices'

interface MarkdownContentProps {
  content: string
  className?: string
  /** The reply is still being written: images wait for the full text. */
  streaming?: boolean
}

type FileLinkTarget = Extract<ChatLinkTarget, { kind: 'file' }>

/**
 * Largest terminal file shown inline in a reply; base64 over the gateway must
 * arrive within its RPC timeout on a phone connection.
 */
const IMAGE_MAX_BYTES = 8 * 1024 * 1024
const IMAGE_FILE_PATTERN = /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i

const MarkdownStreamingContext = React.createContext(false)

/** True inside a reply link, where a control may not be a `<button>` (no interactive content in `<a>`). */
const MarkdownLinkNestingContext = React.createContext(false)

/** Stops a control inside a reply link from also following the link. */
const isolateFromLink = (event: React.SyntheticEvent): void => {
  event.preventDefault()
  event.stopPropagation()
}

/** Copies through the Clipboard API when the page may use it (secure contexts), else a hidden textarea. */
const copyText = async (text: string): Promise<boolean> => {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall back below
  }
  // the usual path on a phone: the page is plain http on the LAN, not a secure context
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  // 16px: iOS zooms into smaller text fields it focuses
  textarea.style.fontSize = '16px'
  document.body.appendChild(textarea)
  textarea.select()
  // iOS Safari ignores select() alone
  textarea.setSelectionRange(0, textarea.value.length)
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

/**
 * Links of agent replies. Web links open in a new browser tab. File links name
 * files on the desktop's terminals, which this device cannot open, so a tap
 * copies the path.
 */
const MarkdownLink: React.FC<React.ComponentPropsWithoutRef<'a'> & ExtraProps> = ({
  node: _node,
  href,
  children,
  ...props
}) => {
  const { t } = useMobileI18n()
  const services = React.useContext(MobileMarkdownServicesContext)
  const target = React.useMemo(() => parseChatLinkTarget(href), [href])

  // a jump within the reply (GFM footnotes and their back-references)
  if (typeof href === 'string' && /^#[^\s#]+$/.test(href)) {
    return (
      <a
        {...props}
        href={href}
        onClick={(event) => {
          event.preventDefault()
          let id = href.slice(1)
          try {
            id = decodeURIComponent(id)
          } catch {
            // keep the raw id
          }
          event.currentTarget
            .closest('[data-markdown-root]')
            ?.querySelector(`[id="${CSS.escape(id)}"]`)
            ?.scrollIntoView({ block: 'nearest' })
        }}
      >
        {children}
      </a>
    )
  }

  if (target.kind === 'web') {
    return (
      <a {...props} href={target.url} target="_blank" rel="noopener noreferrer">
        <MarkdownLinkNestingContext.Provider value={true}>{children}</MarkdownLinkNestingContext.Provider>
      </a>
    )
  }
  if (target.kind === 'file') {
    // an anchor without href, not a button: a reply image inside the link has buttons of its own
    return (
      <a
        role="button"
        tabIndex={0}
        className="md-file-link"
        title={target.path}
        onClick={(event) => {
          event.preventDefault()
          void copyText(target.path).then((copied) => {
            if (copied) services?.notify(t.markdown.pathCopied(target.path))
            else services?.notify(t.markdown.copyFailed(target.path), 'error')
          })
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.currentTarget.click()
          }
        }}
      >
        <MarkdownLinkNestingContext.Provider value={true}>{children}</MarkdownLinkNestingContext.Provider>
      </a>
    )
  }
  return <span title={href || undefined}>{children}</span>
}

type ImageState =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'error'; message: string }

const ImageNote: React.FC<{ text: string; title?: string; action?: { label: string; onClick: () => void } }> = ({
  text,
  title,
  action,
}) => {
  const insideLink = React.useContext(MarkdownLinkNestingContext)
  const runAction = (event: React.SyntheticEvent) => {
    isolateFromLink(event)
    action?.onClick()
  }
  return (
    <span className="md-image-note" title={title}>
      <span>{text}</span>
      {action ? (
        insideLink ? (
          <span
            role="button"
            tabIndex={0}
            className="md-image-note-action"
            onClick={runAction}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') runAction(event)
            }}
          >
            {action.label}
          </span>
        ) : (
          <button type="button" className="md-image-note-action" onClick={runAction}>
            {action.label}
          </button>
        )
      ) : null}
    </span>
  )
}

/**
 * An image URL for file bytes. SVG becomes a data: URL: opened on its own (for
 * example "Open image in new tab"), a data: document has an opaque origin, so
 * an SVG's scripts cannot reach this app's storage (the gateway access token);
 * a blob: URL would carry this app's origin.
 */
const toImageUrl = (contentBase64: string, mimeType: string): { url: string; revoke: boolean } => {
  if (mimeType === 'image/svg+xml') {
    return { url: `data:${mimeType};base64,${contentBase64}`, revoke: false }
  }
  const binary = atob(contentBase64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return { url: URL.createObjectURL(new Blob([bytes], { type: mimeType })), revoke: true }
}

/** `![alt](</abs/path.png>)`: read from the desktop's terminal through the gateway. */
const TerminalImage: React.FC<{ link: FileLinkTarget; alt: string }> = ({ link, alt }) => {
  const { t } = useMobileI18n()
  const services = React.useContext(MobileMarkdownServicesContext)
  const streaming = React.useContext(MarkdownStreamingContext)
  const [state, setState] = React.useState<ImageState>({ status: 'loading' })
  // a tap on Refresh (the desktop's terminals may still have been connecting)
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    if (streaming || !services) return
    let cancelled = false
    let objectUrl: string | null = null
    setState({ status: 'loading' })
    void (async () => {
      const resolution = await services.resolveFileLink(link)
      // scrolled away meanwhile: do not read the file
      if (cancelled) return
      if (!resolution.ok) {
        throw new Error(resolution.reason === 'statFailed' ? t.markdown.imageFailed : t.markdown.terminalUnavailable)
      }
      if (!resolution.exists || resolution.isDirectory) throw new Error(t.markdown.imageNotFound)
      if (!IMAGE_FILE_PATTERN.test(resolution.path)) throw new Error(t.markdown.imageFailed)
      if ((resolution.size ?? 0) > IMAGE_MAX_BYTES) throw new Error(t.markdown.imageTooLarge)
      const file = await services.readFileBase64(resolution.terminalId, resolution.path, IMAGE_MAX_BYTES)
      if (!file.mimeType.startsWith('image/')) throw new Error(t.markdown.imageFailed)
      if (cancelled) return
      const image = toImageUrl(file.contentBase64, file.mimeType)
      if (image.revoke) objectUrl = image.url
      setState({ status: 'ready', url: image.url })
    })().catch((error: unknown) => {
      if (cancelled) return
      setState({
        status: 'error',
        message: error instanceof Error && error.message ? error.message : t.markdown.imageFailed,
      })
    })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [attempt, link.path, link.terminalId, services, streaming, t.markdown])

  if (state.status === 'ready') {
    return (
      <span className="md-image">
        <img src={state.url} alt={alt} loading="lazy" />
      </span>
    )
  }
  return (
    <ImageNote
      text={state.status === 'error' ? `${state.message} · ${alt || link.path}` : t.markdown.imageLoading}
      title={link.path}
      {...(state.status === 'error'
        ? { action: { label: t.common.refresh, onClick: () => setAttempt((n) => n + 1) } }
        : {})}
    />
  )
}

/** `![alt](https://…)`: loaded by this browser only after a tap. */
const WebImage: React.FC<{ url: string; alt: string }> = ({ url, alt }) => {
  const { t } = useMobileI18n()
  const [requested, setRequested] = React.useState(false)
  const host = React.useMemo(() => {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  }, [url])
  if (!requested) {
    return (
      <ImageNote
        text={t.markdown.webImage(host)}
        title={url}
        action={{ label: t.markdown.loadImage, onClick: () => setRequested(true) }}
      />
    )
  }
  return (
    <span className="md-image">
      <img src={url} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
    </span>
  )
}

const MarkdownImage: React.FC<React.ComponentPropsWithoutRef<'img'> & ExtraProps> = ({ node: _node, src, alt }) => {
  const altText = typeof alt === 'string' ? alt : ''
  if (typeof src === 'string' && /^\s*data:/i.test(src)) return <>{altText}</>

  const target = parseChatLinkTarget(src)
  if (target.kind === 'file') return <TerminalImage link={target} alt={altText} />
  if (target.kind === 'web' && /^https?:/i.test(target.url)) return <WebImage url={target.url} alt={altText} />
  return <ImageNote text={altText} />
}

const MARKDOWN_REMARK_PLUGINS = [remarkGfm]

const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
}

/** Destinations are classified by the link and image components, so none is rewritten. */
const keepUrl = (url: string): string => url

export const MarkdownContent: React.FC<MarkdownContentProps> = React.memo(({ content, className, streaming = false }) => {
  return (
    // data-markdown-root: in-reply jumps (footnotes) stay within this reply
    <div className={className} data-markdown-root="">
      <MarkdownStreamingContext.Provider value={streaming}>
        <ReactMarkdown
          remarkPlugins={MARKDOWN_REMARK_PLUGINS}
          components={MARKDOWN_COMPONENTS}
          urlTransform={keepUrl}
        >
          {content}
        </ReactMarkdown>
      </MarkdownStreamingContext.Provider>
    </div>
  )
})
