import assert from "node:assert/strict"
import test from "node:test"
import { readableAgentText, withReadableText } from "./agent-directives.ts"

test("a Codex app directive becomes what it says to the reader, or nothing", () => {
  assert.equal(readableAgentText('::browser-complete{title="Found the page"}'), "Found the page")
  assert.equal(readableAgentText('Committed.\n::git-stage{cwd="C:\\\\repo"}'), "Committed.")
  assert.equal(
    readableAgentText('::code-comment{title="Race" body="Two writers." file="src/a.ts" start=12}'),
    "**Race** · `src/a.ts:12`\n\nTwo writers."
  )
})

test("a directive never flashes while it streams", () => {
  for (const partial of ["::", "::browser-comp", '::browser-complete{title="Fou']) assert.equal(readableAgentText("Text\n" + partial), "Text")
})

test("ordinary text and code keep their colons", () => {
  for (const text of ["Use std::vector here", "a :: b", "```\n::note{title=\"x\"}\n```", "::note{x} then more"]) assert.equal(readableAgentText(text), text)
  const parts = [{ id: "a", type: "text", text: "plain" }, { id: "b", type: "tool" }]
  assert.deepEqual(withReadableText(parts).map((part, index) => part === parts[index]), [true, true], "unchanged parts keep their identity")
})
