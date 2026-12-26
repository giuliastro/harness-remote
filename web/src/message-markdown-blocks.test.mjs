import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import { MARKDOWN_COMPONENTS, Markdown, REMARK_PLUGINS, splitMarkdownBlocks } from "./components/message-markdown.tsx"

const SAMPLES = {
  paragraphs: "First paragraph.\n\nSecond **bold** paragraph.\n\n### Heading\n\nAfter the heading.",
  fencedCodeWithBlankLines: "Intro.\n\n```ts\nconst a = 1\n\n\nconst b = 2\n```\n\nAfter the code.",
  tildeFence: "~~~\nline\n\nstill code\n~~~\n\nDone.",
  looseOrderedList: "Steps:\n\n1. First\n\n2. Second\n\n   Continued paragraph of the second item.\n\n3. Third\n\nAfter the list.",
  bulletListThenParagraph: "- a\n- b\n\nParagraph after list.",
  nestedCodeInList: "- item\n\n  ```js\n  code()\n\n  more()\n  ```\n\n- next item",
  table: "| A | B |\n| --- | --- |\n| 1 | 2 |\n\nBelow the table.",
  blockquote: "> quoted\n>\n> more\n\nAfter.",
  referenceLinks: "See [the docs][d].\n\nMore text.\n\n[d]: https://example.com",
  footnote: "Claim.[^1]\n\nOther.\n\n[^1]: Source.",
  indentedCode: "Text.\n\n    indented code\n\n    more code\n\nText again.",
  unclosedFence: "Streaming:\n\n```py\nprint('hi')\n\nprint('still')",
  crlf: "One.\r\n\r\nTwo.\r\n\r\n- x\r\n- y"
}

const whole = (text) => renderToStaticMarkup(createElement("div", { className: "uw-markdown" },
  createElement(ReactMarkdown, { remarkPlugins: REMARK_PLUGINS, components: MARKDOWN_COMPONENTS }, text)))

// One parse separates top-level blocks with a newline text node, which a block container ignores;
// split parses have none. Everything else - every element and every character - must match.
const blockGaps = (html) => html.replace(/>\n</g, "><")

for (const [name, text] of Object.entries(SAMPLES)) {
  test(`split rendering matches one parse: ${name}`, () => {
    assert.equal(blockGaps(renderToStaticMarkup(createElement(Markdown, { text }))), blockGaps(whole(text)))
  })
}

test("blocks split at safe boundaries and keep fences, lists and indented continuations whole", () => {
  assert.deepEqual(splitMarkdownBlocks(SAMPLES.paragraphs).length, 4)
  assert.equal(splitMarkdownBlocks(SAMPLES.fencedCodeWithBlankLines).length, 3)
  assert.ok(splitMarkdownBlocks(SAMPLES.fencedCodeWithBlankLines)[1].includes("const b = 2"))
  assert.equal(splitMarkdownBlocks(SAMPLES.looseOrderedList).length, 2, "a list stays with the line that introduces it")
  assert.equal(splitMarkdownBlocks(SAMPLES.referenceLinks).length, 1)
  assert.equal(splitMarkdownBlocks(SAMPLES.footnote).length, 1)
  assert.equal(splitMarkdownBlocks("").length, 1)
})
