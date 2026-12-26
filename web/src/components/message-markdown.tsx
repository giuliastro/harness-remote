import { createContext, memo, useContext, useDeferredValue, useEffect, useState, type ComponentProps } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { copyToClipboard } from "../clipboard"
import { CheckIcon, CopyIcon } from "../Icons"

export const REMARK_PLUGINS = [remarkGfm]

/** Reads the source text back out of a rendered subtree, so a copy carries what the agent wrote
 *  rather than what Markdown turned it into. Walking the hast node avoids reaching into React
 *  children, which by this point are elements and no longer strings. */
export function hastText(node: unknown): string {
  if (!node || typeof node !== "object") return ""
  const element = node as { type?: string; value?: string; children?: unknown[] }
  if (element.type === "text") return element.value ?? ""
  if (!Array.isArray(element.children)) return ""
  return element.children.map(hastText).join("")
}

/**
 * `clipboard.ts` was written for this app's plain-http LAN case, where `navigator.clipboard` is
 * absent rather than merely refused, and until now only the retired 2.x shell used it: 3.0 shipped
 * with no way to copy anything out of a conversation at all. Every reference chat client offers this
 * on both code blocks and whole messages, and for an agent that answers with commands and patches it
 * is the most common thing to want from a reply.
 */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  // An empty copy would silently replace whatever the user already had on the clipboard.
  if (!text.trim()) return null

  return (
    <button
      type="button"
      className={`uw-copy-button${copied ? " copied" : ""}`}
      // The label carries the state because the icon alone does not: a checkmark is not text.
      title={copied ? "Copied" : label}
      aria-label={copied ? "Copied" : label}
      onClick={() => {
        void copyToClipboard(text)
        setCopied(true)
      }}
    >
      {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
    </button>
  )
}

/** The parsed destination of a link that leaves for the web; null for a path or another scheme. */
function webUrl(href: string): URL | null {
  try {
    // No base on purpose: a relative path throws, while `https:host` still reads as that host.
    const url = new URL(href.startsWith("//") ? `https:${href}` : href)
    return url.protocol === "http:" || url.protocol === "https:" ? url : null
  } catch {
    return null
  }
}

/** The host to print after a link, because its text can claim any destination. Empty when the text
 *  already is the address, unless a user name disguises it: `https://github.com@evil.example`. */
function hostToShow(href: string, text: string): string {
  const url = webUrl(href)
  if (!url) return ""
  const isAddress = text === url.host || [text, `http://${text}`, `https://${text}`].includes(href)
  return isAddress && !url.username && !url.password ? "" : url.host
}

const InsideLink = createContext(false)

/** Never an `<img>`: it fetches its URL on render, so a poisoned file or page could make the agent
 *  send secrets to any host without a click. */
function MarkdownImage({ src = "", alt }: ComponentProps<"img">) {
  const insideLink = useContext(InsideLink)
  // Text only: a second anchor is invalid, and the image URL would mislabel where the link goes.
  if (insideLink) return <>{alt || "image"}</>
  // <bdi> here and on link hosts: direction overrides in agent text must not reorder an address.
  const label = alt && src ? <>{alt} (<bdi>{src}</bdi>)</> : alt || src
  // A file path, or a URL react-markdown blanked as unsafe, would make a link that opens nothing.
  if (!webUrl(src)) return <>{label}</>
  return <a href={src} target="_blank" rel="noopener noreferrer">{label}</a>
}

/** Stable identity: rebuilding this per render would remount every code block on every token. */
export const MARKDOWN_COMPONENTS: Components = {
  a({ node, href, children, ...rest }) {
    const host = hostToShow(href ?? "", hastText(node))
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
        {host ? <> <bdi>({host})</bdi></> : null}
      </a>
    )
  },
  img: MarkdownImage,
  pre({ node, children, ...rest }) {
    return (
      <div className="uw-code-block">
        <CopyButton text={hastText(node)} label="Copy code" />
        <pre {...rest}>{children}</pre>
      </div>
    )
  }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const LIST_ITEM = /^ {0,3}([-*+]|\d{1,9}[.)])(\s|$)/

/**
 * Split Markdown into top-level blocks that parse the same apart as together, so a streaming reply
 * re-parses only the block still growing instead of the whole text on every token.
 *
 * A split is made only where it cannot change the meaning: at a blank line outside a fenced code
 * block, before a line that starts at the margin and does not continue a list. An indented line
 * after a blank line may be a list item's next paragraph (or indented code), and a list marker may
 * be the next item of a loose list, so both stay with the block above. Reference-style link
 * definitions apply across the whole document; text that has one is not split at all.
 */
export function splitMarkdownBlocks(text: string): string[] {
  if (/^ {0,3}\[[^\]]+\]:\s/m.test(text)) return [text]
  const lines = text.split("\n")
  const blocks: string[] = []
  let current: string[] = []
  let fence = ""
  let blankBefore = false
  for (const line of lines) {
    const opener = line.match(FENCE)?.[1]
    if (fence) {
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && !line.trim().slice(opener.length).trim()) fence = ""
      current.push(line)
      continue
    }
    if (!line.trim()) {
      blankBefore = true
      current.push(line)
      continue
    }
    const atMargin = !/^\s/.test(line)
    if (blankBefore && atMargin && !LIST_ITEM.test(line) && current.some((candidate) => candidate.trim())) {
      blocks.push(current.join("\n"))
      current = []
    }
    blankBefore = false
    if (opener) fence = opener
    current.push(line)
  }
  if (current.length) blocks.push(current.join("\n"))
  return blocks
}

/** One parsed block. Memoised on its text: a finished block never parses again. ReactMarkdown adds
 *  no wrapper element, so the blocks' elements are siblings exactly as one parse would make them. */
const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{text}</ReactMarkdown>
})

export function Markdown({ text }: { text: string }) {
  // Streaming text changes on every token; deferring it lets React finish a frame (scrolling, the
  // composer) before it re-renders the reply, instead of blocking input on a parse.
  const deferred = useDeferredValue(text)
  const blocks = splitMarkdownBlocks(deferred)
  return (
    <div className="uw-markdown">
      {blocks.map((block, index) => <MarkdownBlock text={block} key={index} />)}
    </div>
  )
}
