import type { MessagePart } from "./types"

/**
 * Codex writes instructions for its own desktop app into its replies, one per line:
 * `::browser-complete{title="Found the page"}`, `::git-stage{cwd="..."}`, `::code-comment{...}`.
 * They are not prose. What one says to the reader (its title, its body, the file it is about) is
 * kept as text; one that says nothing to the reader is dropped.
 */
const DIRECTIVE = /^\s*::[a-z][\w-]*\{(.*)\}\s*$/
/** A directive still being streamed: its line has started and its closing brace has not arrived. */
const OPEN_DIRECTIVE = /^\s*::(?:[a-z][\w-]*(?:\{[^}]*)?)?$/
const ATTRIBUTE = /([\w-]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s"}]+))/g

function directiveText(attributes: string): string {
  const values: Record<string, string> = {}
  for (const [, name, quoted, bare] of attributes.matchAll(ATTRIBUTE)) {
    values[name] = quoted !== undefined ? quoted.replace(/\\n/g, "\n").replace(/\\(["\\])/g, "$1") : bare
  }
  const place = values.file ? `\`${values.file}${values.start ? `:${values.start}` : ""}\`` : ""
  if (!values.body) return values.title ?? ""
  return [[values.title ? `**${values.title}**` : "", place].filter(Boolean).join(" · "), values.body].filter(Boolean).join("\n\n")
}

export function readableAgentText(text: string): string {
  if (!text.includes("::")) return text
  const lines = text.split("\n")
  let fenced = false
  let changed = false
  const kept = lines.flatMap((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) return [line]
    const directive = line.match(DIRECTIVE)
    if (directive) {
      changed = true
      const readable = directiveText(directive[1])
      return readable ? [readable] : []
    }
    if (index === lines.length - 1 && OPEN_DIRECTIVE.test(line)) {
      changed = true
      return []
    }
    return [line]
  })
  return changed ? kept.join("\n") : text
}

/** The same parts, except the text ones that carried directives. */
export function withReadableText(parts: MessagePart[]): MessagePart[] {
  return parts.map((part) => {
    if (part.type !== "text" || typeof part.text !== "string") return part
    const text = readableAgentText(part.text)
    return text === part.text ? part : { ...part, text }
  })
}
