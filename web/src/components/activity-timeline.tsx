import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import {
  buildActivityTimeline, describeTool, formatSpan, reasoningHeading, spanMs, summarizeActivity, textValue, thoughtText,
  toolKind, toolStatus, type ActivityItem, type LiveStep, type ToolKind
} from "../activity-model"
import type { ActivityPreferences, ReasoningMode } from "../activity-preferences"
import type { ConversationPartGroup } from "../conversation-parts"
import type { Translator } from "../i18n"
import {
  AlertIcon, CheckIcon, ChevronDownIcon, CommandIcon, FolderIcon, PencilIcon, SearchIcon, ServerIcon, SparkIcon,
  TaskListIcon
} from "../Icons"
import type { MessagePart, TodoItem } from "../types"
import { useTranslator } from "../useTranslator"
import { CopyButton, Markdown } from "./message-markdown"

type ActivityGroupValue = Extract<ConversationPartGroup, { kind: "activity" }>

const OUTPUT_LIMIT = 4_000
/** Colours and cursor moves a command writes for a terminal; here they would be stray characters. */
const TERMINAL_CODES = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
/** A run of calls longer than this keeps only its tail on screen until asked: the newest steps are
 *  the ones a reader is looking for, and twenty identical rows bury the notes between them. */
const STEP_FOLD_THRESHOLD = 8
const STEP_FOLD_KEEP = 5

/**
 * Real icons rather than unicode glyphs: a borrowed character inherits the text metrics and renders
 * as a different shape on every platform - which on Android was a box. Colour stays reserved for
 * status; the kind is carried by the glyph alone.
 */
const KIND_ICON: Record<ToolKind, (props: { size?: number }) => JSX.Element> = {
  run: CommandIcon, read: FolderIcon, edit: PencilIcon, search: SearchIcon, web: ServerIcon,
  task: SparkIcon, todo: TaskListIcon, tool: SparkIcon
}

const COUNT_ORDER: ToolKind[] = ["run", "edit", "read", "search", "web", "task", "todo", "tool"]

function plural(t: Translator, key: string, count: number): string {
  return t(count === 1 ? `${key}.one` : key, { count })
}

/** MCP tools arrive as `mcp__server__do_thing`; the reader wants "do thing". */
function humanizeToolName(name: string): string {
  const bare = name.includes("__") ? name.split("__").pop() || name : name
  const spaced = bare.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim()
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : name
}

function toolVerb(t: Translator, kind: ToolKind, live: boolean, name: string): string {
  if (kind === "tool") return humanizeToolName(name)
  return t(`act.verb.${kind}.${live ? "live" : "done"}`)
}

function firstLine(value: unknown): string {
  return (textValue(value).split(/\r?\n/).find((line) => line.trim()) ?? "").trim()
}

function useElapsed(since: number | undefined, running: boolean): string {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || !since) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [running, since])
  if (!running || !since) return ""
  const ms = now - since
  // A harness that reports seconds where the type says milliseconds would otherwise render a clock
  // reading in decades. Out of range means "no timestamp worth showing".
  return ms > 86_400_000 ? "" : formatSpan(Math.max(0, ms) < 2_000 ? undefined : ms)
}

function Chevron() {
  return <span className="hr-act-chevron" aria-hidden="true"><ChevronDownIcon size={14} /></span>
}

export function UnsupportedPart({ part }: { part: MessagePart }) {
  const label = part.filename || part.tool || part.type || "unknown"
  return <div className="uw-unsupported-part" title={`Unsupported message part: ${part.type}`}>{label}</div>
}

function parseTodos(value: unknown): TodoItem[] | null {
  if (!Array.isArray(value)) return null
  const items = value.filter(
    (item): item is TodoItem => Boolean(item) && typeof item === "object" && typeof (item as TodoItem).content === "string"
  )
  return items.length ? items : null
}

function TodoListView({ items }: { items: TodoItem[] }) {
  return (
    <div className="hr-act-todos" aria-label="Todo list">
      {items.map((item, index) => (
        <div className={`hr-act-todo is-${item.status || "pending"}`} key={item.id || `${index}:${item.content}`}>
          <span aria-hidden="true">{item.status === "completed" ? "✓" : item.status === "in_progress" ? "◐" : "○"}</span>
          <span>{item.content}</span>
        </div>
      ))}
    </div>
  )
}

/** One change, with the lines both sides share at its edges shown once, as context. */
function EditDiff({ path, before, after }: { path?: string; before: string; after: string }) {
  const removed = before ? before.split(/\r?\n/) : []
  const added = after ? after.split(/\r?\n/) : []
  const shortest = Math.min(removed.length, added.length)
  let head = 0
  while (head < shortest && removed[head] === added[head]) head += 1
  let tail = 0
  while (tail < shortest - head && removed[removed.length - 1 - tail] === added[added.length - 1 - tail]) tail += 1
  const rows = [
    ...removed.slice(0, head).map((line) => ({ sign: " ", line })),
    ...removed.slice(head, removed.length - tail).slice(0, 80).map((line) => ({ sign: "-", line })),
    ...added.slice(head, added.length - tail).slice(0, 80).map((line) => ({ sign: "+", line })),
    ...removed.slice(removed.length - tail).map((line) => ({ sign: " ", line }))
  ]
  return (
    <pre className="hr-act-pre hr-act-diff">
      {path ? <span className="hr-act-diff-path">{path}{"\n"}</span> : null}
      {rows.map(({ sign, line }, index) => (
        <span className={sign === "-" ? "is-del" : sign === "+" ? "is-add" : undefined} key={index}>{sign} {line}{"\n"}</span>
      ))}
    </pre>
  )
}

/** A call in one line: what was done and to what. */
function useToolLabel(part: MessagePart): { label: string; target: string } {
  const t = useTranslator()
  const description = describeTool(part)
  if (description.titleOnly) return { label: description.name, target: "" }
  return {
    label: toolVerb(t, description.kind, toolStatus(part) === "running", description.name),
    target: description.target || ""
  }
}

/** What opening a call shows - its input, then its output - or null when there is nothing to open. */
function toolDetails(part: MessagePart) {
  const input = (part.state?.input && typeof part.state.input === "object" ? part.state.input : {}) as Record<string, unknown>
  const description = describeTool(part)
  const output = (textValue(part.state?.error) || textValue(part.state?.output)).replace(TERMINAL_CODES, "").trimEnd()
  const todos = description.kind === "todo" ? parseTodos(input.todos) : null
  const showInput = !description.command && !description.edits.length && !todos
    && ["tool", "task", "web", "search"].includes(description.kind) && Object.keys(input).length > 0
  if (!output && !todos && !description.command && !description.edits.length && !showInput) return null
  return { input, description, output, todos, showInput }
}

function ToolBody({ part }: { part: MessagePart }) {
  const t = useTranslator()
  const details = toolDetails(part)
  if (!details) return null
  const { input, description, output, todos, showInput } = details
  return (
    <div className="hr-act-tool-body">
      {description.command ? (
        <div className="uw-code-block">
          <CopyButton text={description.command} label="Copy command" />
          <pre className="hr-act-pre hr-act-input">{description.command}</pre>
        </div>
      ) : null}
      {description.edits.map((edit, index, all) => <EditDiff {...edit} path={all.length > 1 ? edit.path : undefined} key={index} />)}
      {showInput ? <pre className="hr-act-pre hr-act-input">{JSON.stringify(input, null, 2).slice(0, 2_000)}</pre> : null}
      {todos ? <TodoListView items={todos} /> : null}
      {/* The truncated body is what is on screen, but the copy carries the whole output: a stack
          trace clipped at 4000 characters is the half you cannot paste anywhere useful. */}
      {output && !todos ? (
        <div className="uw-code-block">
          <CopyButton text={output} label="Copy output" />
          <pre className={`hr-act-pre hr-act-output${toolStatus(part) === "error" ? " is-error" : ""}`}>
            {output.length > OUTPUT_LIMIT ? `${output.slice(0, OUTPUT_LIMIT)}\n…` : output}
          </pre>
          {output.length > OUTPUT_LIMIT ? <p className="hr-act-truncated">{t("act.outputTruncated", { count: OUTPUT_LIMIT.toLocaleString() })}</p> : null}
        </div>
      ) : null}
    </div>
  )
}

function ToolRow({ part }: { part: MessagePart }) {
  const t = useTranslator()
  const status = toolStatus(part)
  const { label, target } = useToolLabel(part)
  const [open, setOpen] = useState(false)
  const hasBody = Boolean(toolDetails(part))
  const errorLine = status === "error" ? firstLine(textValue(part.state?.error) || textValue(part.state?.output)) : ""
  const duration = formatSpan(spanMs([part]))
  const kind = toolKind(part)
  const KindIcon = KIND_ICON[kind]

  return (
    <div className={`hr-act-tool is-${status} kind-${kind}${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="hr-act-row hr-act-tool-row"
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="hr-act-kind" aria-hidden="true"><KindIcon size={13} /></span>
        <span className="hr-act-row-label">{label}</span>
        {target ? <code className="hr-act-row-detail">{target}</code> : null}
        {status === "error" ? <span className="hr-act-badge is-error">{t("act.status.failed")}</span> : null}
        {status === "incomplete" ? <span className="hr-act-badge">{t("act.status.incomplete")}</span> : null}
        {duration ? <span className="hr-act-duration">{duration}</span> : null}
        {hasBody ? <Chevron /> : null}
      </button>
      {errorLine && !open ? <div className="hr-act-tool-error">{errorLine}</div> : null}
      {open ? <ToolBody part={part} /> : null}
    </div>
  )
}

function StepList({ parts }: { parts: MessagePart[] }) {
  const t = useTranslator()
  const [showAll, setShowAll] = useState(false)
  const hidden = !showAll && parts.length > STEP_FOLD_THRESHOLD ? parts.length - STEP_FOLD_KEEP : 0

  return (
    <div className="hr-act-steps">
      {hidden ? (
        <button type="button" className="hr-act-more" onClick={() => setShowAll(true)}>
          {plural(t, "act.showEarlier", hidden)}
        </button>
      ) : null}
      {parts.slice(hidden).map((part) => <ToolRow part={part} key={part.id} />)}
    </div>
  )
}

/** Within this distance of the end, a scrolled thought counts as following its newest line. */
const THOUGHT_FOLLOW_PX = 24

/**
 * A thought's text, open. Long reasoning is held to a scrollable window rather than clipped: while it
 * streams, the window follows its newest line unless the reader scrolls back inside it, and "Show
 * all" lifts the limit. Nothing in it is ever out of reach.
 */
function ThoughtBody({ text, streaming }: { text: string; streaming: boolean }) {
  const t = useTranslator()
  const ref = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [capped, setCapped] = useState(true)
  const [overflowing, setOverflowing] = useState(false)
  const [scrolled, setScrolled] = useState(false)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !capped) return
    if (streaming && following.current) element.scrollTop = element.scrollHeight
    const next = element.scrollHeight > element.clientHeight + 1
    setOverflowing((current) => current === next ? current : next)
  }, [text, capped, streaming])

  return (
    <div className="hr-act-thought-body">
      <div
        ref={ref}
        className={`hr-act-thought-scroll${capped ? " is-capped" : ""}${capped && scrolled ? " is-scrolled" : ""}`}
        onScroll={(event) => {
          const element = event.currentTarget
          following.current = element.scrollHeight - element.scrollTop - element.clientHeight <= THOUGHT_FOLLOW_PX
          const next = element.scrollTop > 2
          setScrolled((current) => current === next ? current : next)
        }}
        onWheel={(event) => {
          // Scrolling back through a thought is not scrolling away from the live transcript: keep
          // the wheel from reaching the transcript's own follow logic while this window can move.
          if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) event.stopPropagation()
        }}
      >
        <Markdown text={text} />
      </div>
      {overflowing ? (
        <button type="button" className="hr-act-thought-more" onClick={() => setCapped((value) => !value)}>
          {capped ? t("act.showAll") : t("act.showLess")}
        </button>
      ) : null}
    </div>
  )
}

/** One finished stretch of reasoning: how long it took and what it was about, opened on demand. */
function ThoughtRow({ parts, mode }: { parts: MessagePart[]; mode: ReasoningMode }) {
  const t = useTranslator()
  const text = thoughtText(parts)
  const [open, setOpen] = useState(mode === "expanded")
  useEffect(() => setOpen(mode === "expanded"), [mode])
  const duration = formatSpan(spanMs(parts))
  // A title the model gave its reasoning is the best summary; without one, its opening sentence is.
  const preview = reasoningHeading(text, "first") || (open ? "" : text.replace(/\s+/g, " ").trim().slice(0, 140))

  return (
    <div className={`hr-act-thought${open ? " is-open" : ""}`}>
      <button type="button" className="hr-act-row hr-act-thought-row" aria-expanded={text ? open : undefined} disabled={!text} onClick={() => setOpen((value) => !value)}>
        <span className="hr-act-kind" aria-hidden="true"><SparkIcon size={13} /></span>
        <span className="hr-act-row-label">{duration ? t("act.thoughtFor", { duration }) : t("act.thought")}</span>
        {preview ? <span className="hr-act-row-detail">{preview}</span> : null}
        {text ? <Chevron /> : null}
      </button>
      {open && text ? <ThoughtBody text={text} streaming={false} /> : null}
    </div>
  )
}

/** Memoised on the text: a live turn re-renders for every chunk, and re-parsing every earlier note's
 *  Markdown on each one is the cost a long turn would feel. */
const Note = memo(function Note({ part }: { part: MessagePart }) {
  return <div className="hr-act-note"><Markdown text={part.text || ""} /></div>
}, (previous, next) => previous.part.text === next.part.text)

/** What the harness itself has to say about the turn. It is a row, never prose: not the agent's words. */
export function NoticeRow({ part }: { part: MessagePart }) {
  const t = useTranslator()
  const [open, setOpen] = useState(false)
  const text = part.text?.trim() ?? ""
  const warning = part.severity === "warning" || part.severity === "error"
  // Codex's name for a PostToolUse hook that replaces what a tool returned. The turn goes on.
  const label = part.title === "PostToolUse hook stopped the turn" ? t("act.hookReplaced") : part.title || t("act.count.notice.one")
  return (
    <div className={`hr-act-notice${open ? " is-open" : ""}`}>
      <button type="button" className="hr-act-row hr-act-notice-row" aria-expanded={text ? open : undefined} disabled={!text} onClick={() => setOpen((value) => !value)}>
        <span className="hr-act-kind" aria-hidden="true">{warning ? <AlertIcon size={13} /> : <SparkIcon size={13} />}</span>
        <span className="hr-act-row-label">{label}</span>
        {text && !open ? <span className="hr-act-row-detail">{firstLine(text)}</span> : null}
        {text ? <Chevron /> : null}
      </button>
      {open ? <div className="hr-act-tool-body"><pre className="hr-act-pre hr-act-output">{text}</pre></div> : null}
    </div>
  )
}

/** What the turn did, by kind. Failed calls are deliberately not counted apart: an agent's failed
 *  grep or red test run is part of how it works. A failure that matters ends the turn, and that is
 *  reported under the answer. */
function summaryText(t: Translator, parts: MessagePart[]): string {
  const summary = summarizeActivity(parts)
  return COUNT_ORDER
    .filter((kind) => summary.counts[kind])
    .map((kind) => plural(t, `act.count.${kind}`, summary.counts[kind] ?? 0))
    .join(" · ")
}

function WorkItem({ item, mode }: { item: ActivityItem; mode: ReasoningMode }) {
  if (item.kind === "note") return <Note part={item.part} />
  if (item.kind === "thought") return <ThoughtRow parts={item.parts} mode={mode} />
  if (item.kind === "steps") return <StepList parts={item.parts} />
  if (item.kind === "notice") return <NoticeRow part={item.part} />
  return <UnsupportedPart part={item.part} />
}

/** Everything the agent did between two notes, as one row that opens its own steps under it. */
function StepGroup({ items, mode }: { items: ActivityItem[]; mode: ReasoningMode }) {
  const t = useTranslator()
  const [open, setOpen] = useState(false)
  const tools = items.flatMap((item) => item.kind === "steps" ? item.parts : [])
  const notices = items.filter((item) => item.kind === "notice").length
  const label = [
    summaryText(t, tools),
    items.some((item) => item.kind === "thought") ? t("act.thought") : "",
    notices ? plural(t, "act.count.notice", notices) : ""
  ].filter(Boolean).join(" · ")
  return (
    <div className={`hr-act-group${open ? " is-open" : ""}`}>
      <button type="button" className="hr-act-row hr-act-group-row" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="hr-act-kind" aria-hidden="true"><TaskListIcon size={13} /></span>
        <span className="hr-act-row-label">{label}</span>
        <Chevron />
      </button>
      {open ? <div className="hr-act-group-body">{items.map((item) => <WorkItem item={item} mode={mode} key={item.id} />)}</div> : null}
    </div>
  )
}

/**
 * The work of a turn, in order. `groups` keeps the agent's notes as prose and folds what it did
 * between two of them into one row; a single call or thought is its own row, since a group of one
 * would only hide its name. `steps` lists every call. The same list is drawn while the turn runs and
 * when its summary is opened afterwards.
 */
function WorkList({ items, detail, mode, live = false }: { items: ActivityItem[]; detail: "groups" | "steps"; mode: ReasoningMode; live?: boolean }) {
  // An agent that writes no notes leaves one group. Live, that is one row counting up instead of a
  // wall of steps; opened from the summary, which already gave the counts, it shows what is in it.
  const flat = detail === "steps" || (!live && !items.some((item) => item.kind === "note"))
  const blocks: ReactNode[] = []
  let pending: ActivityItem[] = []
  const flush = () => {
    if (!pending.length) return
    const count = pending.reduce((total, item) => total + (item.kind === "steps" ? item.parts.length : 1), 0)
    blocks.push(count === 1
      ? <WorkItem item={pending[0]} mode={mode} key={pending[0].id} />
      : <StepGroup items={pending} mode={mode} key={`group:${pending[0].id}`} />)
    pending = []
  }
  for (const item of items) {
    if (!flat && (item.kind === "steps" || item.kind === "thought" || item.kind === "notice")) { pending.push(item); continue }
    flush()
    blocks.push(<WorkItem item={item} mode={mode} key={item.id} />)
  }
  flush()
  return <div className="hr-act-timeline">{blocks}</div>
}

/**
 * One turn's work. While the turn runs it is the bare list of what is already done; the step in
 * progress is not in it, but on the reply's last line (`LiveRow`). When the turn ends the list folds
 * into one summary row above the answer, and opening that row shows the same list again.
 */
export function ActivitySection({ group, preferences, turnMs }: {
  group: ActivityGroupValue
  preferences: ActivityPreferences
  /** How long the whole turn took, when known: the time its last line counted up to. */
  turnMs?: number
}) {
  const t = useTranslator()
  const running = group.status === "running"
  const failed = group.status === "error"
  const defaultOpen = failed || preferences.finished !== "collapsed"
  const [open, setOpen] = useState(defaultOpen)
  const headRef = useRef<HTMLDivElement>(null)
  useEffect(() => setOpen(defaultOpen), [defaultOpen])

  const all = buildActivityTimeline(group.parts)
  const items = preferences.reasoning === "hidden" ? all.filter((item) => item.kind !== "thought") : all

  if (running) {
    const shown = preferences.live === "collapsed" ? []
      : preferences.live === "latest" ? items.filter((item) => item.kind === "note").slice(-1)
        : items
    if (!shown.length) return null
    return (
      <section className="hr-activity is-running" aria-label={t("act.label")}>
        <WorkList live items={shown} detail={preferences.live === "expanded" ? "steps" : "groups"} mode={preferences.reasoning} />
      </section>
    )
  }

  const duration = formatSpan(turnMs ?? summarizeActivity(group.parts).durationMs)
  const counts = summaryText(t, group.parts)
  const title = failed ? t("act.failed") : duration ? t("act.workedFor", { duration }) : t("act.worked")
  const expandable = items.length > 0

  function toggle() {
    const next = !open
    setOpen(next)
    // Collapsing from the stuck header of a long section would leave the reader staring at whatever
    // came after it; bring the header back instead.
    if (!next) window.requestAnimationFrame(() => headRef.current?.scrollIntoView({ block: "nearest" }))
  }

  return (
    <section className={`hr-activity is-${group.status}${open ? " is-open" : ""}`} aria-label={t("act.label")}>
      {/* The sticky header's travel ends with this wrapper, so it never slides over the answer. */}
      <div className="hr-activity-frame">
      <div className="hr-activity-head" ref={headRef}>
        <button type="button" className="hr-act-row hr-activity-toggle" aria-expanded={expandable ? open : undefined} disabled={!expandable} onClick={toggle}>
          <span className="hr-act-kind" aria-hidden="true">{failed ? <AlertIcon size={13} /> : <CheckIcon size={13} />}</span>
          <span className="hr-act-row-label">{title}</span>
          {counts ? <span className="hr-act-row-detail">{counts}</span> : null}
          {expandable ? <Chevron /> : null}
          {open && expandable ? <span className="hr-activity-hint">{t("act.hide")}</span> : null}
        </button>
      </div>
      {open && expandable ? <WorkList items={items} detail={preferences.finished === "expanded" ? "steps" : "groups"} mode={preferences.reasoning} /> : null}
      </div>
    </section>
  )
}

/** What the conversation knows about the turn in progress and a message alone does not. */
export type LiveTurn = {
  /** When the prompt was sent: the turn has one clock, and it starts there. */
  since?: number
  /** The agent has stopped to ask the user something. */
  attention?: boolean
  /** When the prompt a reply answers was sent. Stable, so a streaming turn re-renders no old reply. */
  promptSentAt?: (messageID: string) => number | undefined
}
export const LiveTurnContext = createContext<LiveTurn>({})

function LiveClock({ since }: { since?: number }) {
  const [mountedAt] = useState(() => Date.now())
  const elapsed = useElapsed(since ?? mountedAt, true)
  return elapsed ? <span className="hr-act-duration">{elapsed}</span> : null
}

/**
 * The last line of a live reply, from the moment the prompt is sent until the turn ends: the one
 * place that says what is happening now, and the only thing on screen that moves. The step it names
 * is shown nowhere else until it is done, when it takes its place in the work above. It opens like
 * every other row: reasoning streams under it, a running command shows what was asked of it.
 */
export function LiveRow({ step = null, starting = false, reasoning }: { step?: LiveStep | null; starting?: boolean; reasoning: ReasoningMode }) {
  const t = useTranslator()
  const { since, attention } = useContext(LiveTurnContext)
  const thinking = step?.kind === "thinking"
  const text = thinking && reasoning !== "hidden" ? thoughtText(step.parts) : ""
  const tools = step?.kind === "tools" ? step.parts : []
  const tool = tools[tools.length - 1]
  // A choice made by hand belongs to the step it was made on; the next step starts from the setting.
  const stepKey = step?.parts[0]?.id ?? ""
  const [chosen, setChosen] = useState<{ key: string; open: boolean } | null>(null)
  const hasBody = Boolean(text) || tools.some((part) => toolDetails(part))
  const open = hasBody && (chosen?.key === stepKey ? chosen.open : thinking && (reasoning === "live" || reasoning === "expanded"))
  const toolDescription = tool ? describeTool(tool) : null
  const label = attention ? t("act.waitingForYou")
    : starting ? t("act.starting")
      : thinking ? t("act.thinking")
        : step?.kind === "writing" ? t("act.writing")
          : toolDescription ? (toolDescription.titleOnly ? toolDescription.name : toolVerb(t, toolDescription.kind, true, toolDescription.name))
            : t("act.working")
  const detail = attention ? ""
    : toolDescription ? `${toolDescription.titleOnly ? "" : toolDescription.target || ""}${tools.length > 1 ? ` +${tools.length - 1}` : ""}`.trim()
      : thinking && !open && reasoning !== "hidden" ? reasoningHeading(text, "last") : ""

  return (
    <div className={`hr-live${attention ? " is-attention" : ""}${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="hr-act-row hr-live-row"
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
        onClick={() => setChosen({ key: stepKey, open: !open })}
      >
        <span className="hr-act-kind" aria-hidden="true">{attention ? <span className="hr-act-dot" /> : <span className="hr-act-spinner" />}</span>
        <span className="hr-act-row-label" role="status">{label}</span>
        {detail ? <span className={`hr-act-row-detail${tool ? " is-code" : ""}`}>{detail}</span> : null}
        <LiveClock since={since} />
        {hasBody ? <Chevron /> : null}
      </button>
      {open && text ? <ThoughtBody text={text} streaming key={stepKey} /> : null}
      {open && tools.length ? tools.map((part) => <ToolBody part={part} key={part.id} />) : null}
    </div>
  )
}
