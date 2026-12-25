import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import {
  buildActivityTimeline, currentStep, type CurrentStep, describeTool, formatSpan, isThoughtRunning, latestActivityTail, reasoningHeading,
  spanMs, startedAt, summarizeActivity, textValue, thoughtText, toolKind, toolStatus, type ActivityItem, type ToolKind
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

/** "Expand all" / "Collapse all" reaches every row through this: a new version is a new order. */
type DetailCommand = { open: boolean; version: number } | null

const OUTPUT_LIMIT = 4_000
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

/** What a live turn is doing now, in the few words a status line has room for. */
function describeStep(t: Translator, step: CurrentStep | null): string {
  if (!step) return ""
  if (step.kind === "thinking") return step.heading || t("act.thinking")
  if (step.kind === "writing") return t("act.writing")
  const description = describeTool(step.part)
  if (description.titleOnly) return description.name
  const verb = toolVerb(t, toolKind(step.part), true, description.name)
  return description.target ? `${verb} ${description.target}` : verb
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

function useDetailCommand(command: DetailCommand, apply: (open: boolean) => void): void {
  const applyRef = useRef(apply)
  applyRef.current = apply
  useEffect(() => {
    if (command) applyRef.current(command.open)
  }, [command])
}

function StatusGlyph({ status }: { status: string }) {
  return (
    <span className={`hr-act-glyph is-${status}`} aria-hidden="true">
      {status === "running" ? <span className="hr-act-spinner" />
        : status === "error" ? <AlertIcon size={12} />
          : status === "completed" ? <CheckIcon size={12} />
            : <span className="hr-act-dot" />}
    </span>
  )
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

function EditDiff({ before, after }: { before: string; after: string }) {
  const lines = (text: string, sign: string) => text ? text.split(/\r?\n/).slice(0, 80).map((line) => `${sign} ${line}`) : []
  return (
    <pre className="hr-act-pre hr-act-diff">
      {lines(before, "-").map((line, index) => <span className="is-del" key={`d${index}`}>{line}{"\n"}</span>)}
      {lines(after, "+").map((line, index) => <span className="is-add" key={`a${index}`}>{line}{"\n"}</span>)}
    </pre>
  )
}

function ToolRow({ part, command }: { part: MessagePart; command: DetailCommand }) {
  const t = useTranslator()
  const state = part.state
  const status = toolStatus(part)
  const description = describeTool(part)
  const [open, setOpen] = useState(false)
  useDetailCommand(command, setOpen)

  const input = (state?.input && typeof state.input === "object" ? state.input : {}) as Record<string, unknown>
  const error = textValue(state?.error)
  const output = error || textValue(state?.output)
  const todos = description.kind === "todo" ? parseTodos(input.todos) : null
  const showInput = !description.command && !description.edit && !todos
    && ["tool", "task", "web", "search"].includes(description.kind) && Object.keys(input).length > 0
  const hasBody = Boolean(output || todos || description.command || description.edit || showInput)
  const errorLine = status === "error" ? firstLine(output) : ""
  const duration = formatSpan(spanMs([part]))
  const KindIcon = KIND_ICON[description.kind]
  const label = description.titleOnly
    ? description.name
    : toolVerb(t, description.kind, status === "running", description.name)

  return (
    <div className={`hr-act-tool is-${status} kind-${description.kind}${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="hr-act-tool-row"
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="hr-act-kind" aria-hidden="true"><KindIcon size={13} /></span>
        <span className="hr-act-tool-label">
          <span className="hr-act-tool-verb">{label}</span>
          {description.target && !description.titleOnly ? <code className="hr-act-tool-target">{description.target}</code> : null}
        </span>
        {status === "error" ? <span className="hr-act-badge is-error">{t("act.status.failed")}</span> : null}
        {status === "incomplete" ? <span className="hr-act-badge">{t("act.status.incomplete")}</span> : null}
        {duration ? <span className="hr-act-duration">{duration}</span> : null}
        {status === "running" ? <StatusGlyph status="running" /> : null}
        {hasBody ? <Chevron /> : <span className="hr-act-chevron" aria-hidden="true" />}
      </button>
      {errorLine && !open ? <div className="hr-act-tool-error">{errorLine}</div> : null}
      {open ? (
        <div className="hr-act-tool-body">
          {description.command ? (
            <div className="uw-code-block">
              <CopyButton text={description.command} label="Copy command" />
              <pre className="hr-act-pre hr-act-input">{description.command}</pre>
            </div>
          ) : null}
          {description.edit ? <EditDiff before={description.edit.before} after={description.edit.after} /> : null}
          {showInput ? <pre className="hr-act-pre hr-act-input">{JSON.stringify(input, null, 2).slice(0, 2_000)}</pre> : null}
          {todos ? <TodoListView items={todos} /> : null}
          {/* The truncated body is what is on screen, but the copy carries the whole output: a stack
              trace clipped at 4000 characters is the half you cannot paste anywhere useful. */}
          {output && !todos ? (
            <div className="uw-code-block">
              <CopyButton text={output} label="Copy output" />
              <pre className={`hr-act-pre hr-act-output${status === "error" ? " is-error" : ""}`}>
                {output.length > OUTPUT_LIMIT ? `${output.slice(0, OUTPUT_LIMIT)}\n…` : output}
              </pre>
              {output.length > OUTPUT_LIMIT ? <p className="hr-act-truncated">{t("act.outputTruncated", { count: OUTPUT_LIMIT.toLocaleString() })}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function StepList({ parts, command }: { parts: MessagePart[]; command: DetailCommand }) {
  const t = useTranslator()
  const [showAll, setShowAll] = useState(false)
  useDetailCommand(command, (open) => { if (open) setShowAll(true) })
  const hidden = !showAll && parts.length > STEP_FOLD_THRESHOLD ? parts.length - STEP_FOLD_KEEP : 0

  return (
    <div className="hr-act-steps">
      {hidden ? (
        <button type="button" className="hr-act-more" onClick={() => setShowAll(true)}>
          {plural(t, "act.showEarlier", hidden)}
        </button>
      ) : null}
      {parts.slice(hidden).map((part) => <ToolRow part={part} command={command} key={part.id} />)}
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

/**
 * One stretch of reasoning. How it opens follows the reader's reasoning setting: `live` opens it
 * while it streams and folds it to one line when it ends, `expanded` keeps it open, `collapsed`
 * keeps it to one line. A thought the reader opened or closed by hand stays as they left it until
 * the setting itself changes.
 */
function ThoughtRow({ parts, mode, command }: { parts: MessagePart[]; mode: ReasoningMode; command: DetailCommand }) {
  const t = useTranslator()
  const running = isThoughtRunning(parts)
  const text = thoughtText(parts)
  const wantsOpen = mode === "expanded" || (mode === "live" && running)
  const [open, setOpen] = useState(wantsOpen)
  const touched = useRef(false)
  const appliedMode = useRef(mode)
  useEffect(() => {
    if (appliedMode.current !== mode) {
      appliedMode.current = mode
      touched.current = false
    }
    if (!touched.current) setOpen(wantsOpen)
  }, [wantsOpen, mode])
  useDetailCommand(command, (next) => {
    touched.current = true
    setOpen(next)
  })
  const duration = formatSpan(spanMs(parts))
  const label = running ? t("act.thinking") : duration ? t("act.thoughtFor", { duration }) : t("act.thought")
  // A title the model gave its reasoning is the best one-line summary: the newest while it thinks,
  // the first once it is done. Without one, the stream's end is the news while it runs and its
  // opening sentence says what it was about afterwards.
  const heading = reasoningHeading(text, running ? "last" : "first")
  const flat = text.replace(/\s+/g, " ").trim()
  const preview = heading || (open || !flat ? "" : running ? `…${flat.slice(-140)}` : flat.slice(0, 140))

  return (
    <div className={`hr-act-thought${running ? " is-running" : ""}${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="hr-act-thought-row"
        aria-expanded={text ? open : undefined}
        disabled={!text}
        onClick={() => {
          touched.current = true
          setOpen((value) => !value)
        }}
      >
        <span className="hr-act-kind" aria-hidden="true">{running ? <span className="hr-act-spinner" /> : <SparkIcon size={13} />}</span>
        <span className="hr-act-thought-label">{label}</span>
        {preview ? <span className={`hr-act-thought-preview${heading ? " is-heading" : ""}`}>{preview}</span> : <span />}
        {text ? <Chevron /> : <span className="hr-act-chevron" aria-hidden="true" />}
      </button>
      {open && text ? <ThoughtBody text={text} streaming={running} /> : null}
    </div>
  )
}

/** Memoised on the text: the live clock re-renders the section every second, and re-parsing every
 *  note's Markdown on each tick is the cost a long turn would feel. */
const Note = memo(function Note({ part }: { part: MessagePart }) {
  return <div className="hr-act-note"><Markdown text={part.text || ""} /></div>
}, (previous, next) => previous.part.text === next.part.text)

/**
 * A collapsed live section's view: the agent's newest note in full and the thought it is on now.
 * Nothing here is clipped - a long thought scrolls inside its own window - so the newest update is
 * always readable from its first word.
 */
function LatestTail({ items, mode }: { items: ActivityItem[]; mode: ReasoningMode }) {
  if (!items.length) return null
  return (
    <div className="hr-act-latest">
      {items.map((item) => item.kind === "note"
        ? <Note part={item.part} key={item.id} />
        : item.kind === "thought" ? <ThoughtRow parts={item.parts} mode={mode} command={null} key={item.id} /> : null)}
    </div>
  )
}

function visibleItems(parts: MessagePart[], preferences: ActivityPreferences): ActivityItem[] {
  const items = buildActivityTimeline(parts)
  return preferences.reasoning === "hidden" ? items.filter((item) => item.kind !== "thought") : items
}

function Timeline({ items, preferences, command }: { items: ActivityItem[]; preferences: ActivityPreferences; command: DetailCommand }) {
  return (
    <div className="hr-act-timeline">
      {items.map((item) => {
        if (item.kind === "note") return <Note part={item.part} key={item.id} />
        if (item.kind === "thought") return <ThoughtRow parts={item.parts} mode={preferences.reasoning} command={command} key={item.id} />
        if (item.kind === "steps") return <StepList parts={item.parts} command={command} key={item.id} />
        return <UnsupportedPart part={item.part} key={item.id} />
      })}
    </div>
  )
}

/**
 * Everything the agent did between two notes, as one chip. The chip opens its own steps in place,
 * right under it, and the same chip closes them: opening one group never unfolds the whole turn.
 */
function ChipGroup({ items, running, mode }: { items: ActivityItem[]; running: boolean; mode: ReasoningMode }) {
  const t = useTranslator()
  const [open, setOpen] = useState(false)
  const tools = items.flatMap((item) => item.kind === "steps" ? item.parts : [])
  // The chip spins only while one of its own calls runs: a turn that has moved on to writing its
  // answer is not still running the command before it.
  const spinning = running && tools.some((part) => toolStatus(part) === "running")
  const thoughts = items.filter((item) => item.kind === "thought").length
  const label = [tools.length ? summaryText(t, tools) : "", thoughts ? t("act.thought") : ""].filter(Boolean).join(" · ")
  return (
    <div className={`hr-act-group${open ? " is-open" : ""}`}>
      <button type="button" className="hr-act-chip" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {spinning ? <span className="hr-act-spinner" aria-hidden="true" /> : <Chevron />}
        <span>{label || t("act.steps.one")}</span>
      </button>
      {open ? (
        <div className="hr-act-group-body">
          {items.map((item) => item.kind === "steps" ? <StepList parts={item.parts} command={null} key={item.id} />
            : item.kind === "thought" ? <ThoughtRow parts={item.parts} mode={mode} command={null} key={item.id} /> : null)}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The agent's notes in order, with everything it did between two notes reduced to one chip. This is
 * the view for "tell me what happened" without the "show me how": the notes are the agent's own
 * account, and the chip is where the evidence is one tap away. While the turn runs, the thought it
 * is on now is shown as itself after the last note - that is what the agent is doing at this moment.
 */
function Highlights({ items, running, mode }: { items: ActivityItem[]; running: boolean; mode: ReasoningMode }) {
  let liveThought = -1
  if (running) {
    for (let index = items.length - 1; index >= 0 && items[index].kind !== "note"; index -= 1) {
      const item = items[index]
      if (item.kind === "thought" && thoughtText(item.parts)) { liveThought = index; break }
    }
  }
  if (!items.some((item) => item.kind === "note") && liveThought < 0) return null
  const blocks: ReactNode[] = []
  let pending: ActivityItem[] = []
  const flush = () => {
    if (!pending.length) return
    // Thinking alone between two notes reads better as the thought's own line - its title says
    // what it was about - than as a chip that only says "Thought".
    if (pending.length === 1 && pending[0].kind === "thought") {
      const thought = pending[0]
      blocks.push(<ThoughtRow parts={thought.parts} mode={mode} command={null} key={thought.id} />)
      pending = []
      return
    }
    blocks.push(<ChipGroup items={pending} running={running} mode={mode} key={`chip:${pending[0].id}`} />)
    pending = []
  }
  items.forEach((item, index) => {
    if (item.kind === "note") {
      flush()
      blocks.push(<Note part={item.part} key={item.id} />)
    } else if (index === liveThought && item.kind === "thought") {
      flush()
      blocks.push(<ThoughtRow parts={item.parts} mode={mode} command={null} key={item.id} />)
    } else {
      pending.push(item)
    }
  })
  flush()
  return <div className="hr-act-highlights">{blocks}</div>
}

/**
 * What the turn did, by kind. Failed calls are deliberately not counted here: an agent's failed grep
 * or red test run is part of how it works, and it recovers on its own. A failure that matters ends
 * the turn, and that is reported under the answer rather than in this line.
 */
function summaryText(t: Translator, parts: MessagePart[]): string {
  const summary = summarizeActivity(parts)
  return COUNT_ORDER
    .filter((kind) => summary.counts[kind])
    .map((kind) => plural(t, `act.count.${kind}`, summary.counts[kind] ?? 0))
    .join(" · ")
}

/**
 * One turn's Activity: a single header line that always says what happened, and below it as much
 * detail as the reader's settings ask for - from nothing, through the agent's own notes, to every
 * step. Open, the header sticks to the top of the transcript so collapsing is one click away however
 * far the steps have pushed it, and a second Collapse waits at the bottom.
 */
export function ActivitySection({ group, preferences, following, since }: {
  group: ActivityGroupValue
  preferences: ActivityPreferences
  /** A live turn's parts after this section - the answer being written - for the header's step. */
  following?: MessagePart[]
  /** When the live turn began, for its clock before any part carries a time of its own. */
  since?: number
}) {
  const t = useTranslator()
  const running = group.status === "running"
  const failed = group.status === "error"
  const defaultOpen = running ? preferences.live === "expanded" : failed || preferences.finished === "expanded"
  const [open, setOpen] = useState(defaultOpen)
  const touched = useRef(false)
  const headRef = useRef<HTMLDivElement>(null)
  const preferencesKey = `${preferences.live}|${preferences.finished}`
  const appliedPreferences = useRef(preferencesKey)

  useEffect(() => {
    // A Settings change is a new instruction for every section; a phase change (the turn finishing)
    // is not, so a section the reader opened or closed by hand during the run stays as they left it.
    if (appliedPreferences.current !== preferencesKey) {
      appliedPreferences.current = preferencesKey
      touched.current = false
    }
    if (!touched.current) setOpen(defaultOpen)
  }, [defaultOpen, preferencesKey])

  const items = visibleItems(group.parts, preferences)
  const elapsed = useElapsed(startedAt(group.parts) ?? since, running)
  const duration = formatSpan(summarizeActivity(group.parts).durationMs)
  const counts = summaryText(t, group.parts)
  const step = running ? currentStep(following?.length ? [...group.parts, ...following] : group.parts) : null
  const stepText = describeStep(t, step)
  const title = running ? t("act.working")
    : failed ? t("act.failed")
      : duration ? t("act.workedFor", { duration }) : t("act.worked")
  const collapsedView = running
    ? preferences.live === "latest" || preferences.live === "highlights" ? preferences.live : "none"
    : preferences.finished === "highlights" ? "highlights" : "none"
  const latest = collapsedView === "latest" ? latestActivityTail(items) : []
  // Collapsed on the agent's notes, the chips between them already count every step: the header
  // keeps the duration and drops a second copy of the same counts.
  const countsInChips = !open && collapsedView === "highlights" && items.some((item) => item.kind === "note")
  const expandable = items.length > 0

  function toggle(next = !open) {
    touched.current = true
    setOpen(next)
    if (!next) {
      // Collapsing from the bottom of a long section would leave the reader staring at whatever
      // came after it; bring the header back instead.
      window.requestAnimationFrame(() => headRef.current?.scrollIntoView({ block: "nearest" }))
    }
  }

  return (
    <section className={`hr-activity is-${group.status}${open ? " is-open" : ""}`} aria-label={t("act.label")}>
      {/* The sticky header's travel ends with this wrapper, so it never slides over the footer. */}
      <div className="hr-activity-frame">
      <div className="hr-activity-head" ref={headRef}>
        <button
          type="button"
          className="hr-activity-toggle"
          aria-expanded={expandable ? open : undefined}
          disabled={!expandable}
          onClick={() => toggle()}
        >
          <StatusGlyph status={group.status} />
          <span className="hr-activity-title">{title}</span>
          {stepText ? <span className="hr-activity-step">{stepText}</span> : null}
          {!stepText && counts && !countsInChips ? <span className="hr-activity-counts">{counts}</span> : null}
          <span className="hr-activity-fill" />
          {elapsed ? <span className="hr-act-duration">{elapsed}</span> : null}
          {/* Open, the header says how to close it in words: a chevron alone did not. */}
          {open ? <span className="hr-activity-hint">{t("act.hide")}</span> : null}
          {expandable ? <Chevron /> : null}
        </button>
      </div>
      {open ? <Timeline items={items} preferences={preferences} command={null} /> : null}
      </div>
      {open && items.length > 3 ? (
        <button type="button" className="hr-activity-foot" onClick={() => toggle(false)}>
          <Chevron />
          <span>{t("act.collapse")}</span>
        </button>
      ) : null}
      {open ? null : collapsedView === "highlights" ? (
        <Highlights items={items} running={running} mode={preferences.reasoning} />
      ) : (
        <LatestTail items={latest} mode={preferences.reasoning} />
      )}
    </section>
  )
}

/** How long the status line stays to say the turn has finished, before it steps aside. */
const TURN_DONE_FLASH_MS = 3_000

/**
 * The one place that always says whether the agent is still working, however far the reader has
 * scrolled. It floats over the bottom of the transcript, just above the composer: the agent, what it
 * is doing right now and for how long. Between two steps - a command just finished, the next not
 * started - it still reads as working, which the turn's own header, scrolled away, could not say.
 * Off the live tail, it is also the way back to it. When the turn ends it says so briefly and goes.
 */
export function LiveTurnStatus({ live, parts, agentLabel, since, awayFromTail, onJump }: {
  live: boolean
  /** The live reply's parts, when it has a message yet. */
  parts: MessagePart[]
  agentLabel: string
  since?: number
  awayFromTail: boolean
  onJump: () => void
}) {
  const t = useTranslator()
  const [done, setDone] = useState(false)
  const wasLive = useRef(live)
  const startedRef = useRef<number | undefined>(undefined)
  if (live && startedRef.current === undefined) startedRef.current = Date.now()
  if (!live) startedRef.current = undefined
  useEffect(() => {
    if (wasLive.current && !live) {
      setDone(true)
      const timer = window.setTimeout(() => setDone(false), TURN_DONE_FLASH_MS)
      wasLive.current = live
      return () => window.clearTimeout(timer)
    }
    if (live) setDone(false)
    wasLive.current = live
    return undefined
  }, [live])
  const elapsed = useElapsed(since ?? startedRef.current, live)
  if (!live && !done) return null
  const step = live ? describeStep(t, currentStep(parts)) : ""
  return (
    <button
      type="button"
      className={`hr-turn-status${live ? " is-live" : " is-done"}${awayFromTail ? " is-away" : ""}`}
      onClick={onJump}
      aria-live="polite"
      title={awayFromTail ? t("act.jumpToReply") : undefined}
    >
      {live ? <span className="hr-act-spinner" aria-hidden="true" /> : <span className="hr-turn-status-check" aria-hidden="true"><CheckIcon size={12} /></span>}
      <span className="hr-turn-status-text">
        <strong>{live ? t("act.agentWorking", { agent: agentLabel }) : t("act.agentDone", { agent: agentLabel })}</strong>
        {step ? <span className="hr-turn-status-step">{step}</span> : null}
      </span>
      {elapsed ? <span className="hr-act-duration">{elapsed}</span> : null}
      {awayFromTail ? <span className="hr-turn-status-jump" aria-hidden="true"><ChevronDownIcon size={14} /></span> : null}
    </button>
  )
}
