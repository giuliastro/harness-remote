import { useEffect, useState } from "react"
import { APP_PREFERENCES_CHANGED_EVENT, notifyPreferencesChanged } from "./appPreferences"

/**
 * How much of a turn's Activity - the agent's notes, reasoning and tool calls - the transcript shows.
 *
 * Two moments need different answers. While the agent works, the reader wants to know what it is
 * doing and what it last said, without the transcript filling with tool rows. Once it has answered,
 * the answer is what matters and the work behind it is reference material. So each moment has its
 * own setting, plus one for reasoning, which is the longest and least often read part of a turn.
 */
export type LiveActivityMode = "latest" | "highlights" | "expanded" | "collapsed"
export type FinishedActivityMode = "collapsed" | "highlights" | "expanded"
/** `live` opens a thought while it streams and folds it to one line once it ends; `collapsed` keeps
 *  it to one line throughout; `expanded` keeps every thought open; `hidden` drops reasoning. */
export type ReasoningMode = "live" | "collapsed" | "expanded" | "hidden"

export type ActivityPreferences = {
  live: LiveActivityMode
  finished: FinishedActivityMode
  reasoning: ReasoningMode
}

export const LIVE_ACTIVITY_MODES: LiveActivityMode[] = ["highlights", "latest", "expanded", "collapsed"]
export const FINISHED_ACTIVITY_MODES: FinishedActivityMode[] = ["collapsed", "highlights", "expanded"]
export const REASONING_MODES: ReasoningMode[] = ["live", "collapsed", "expanded", "hidden"]

/**
 * While the agent works, its own notes stay on screen with its tool calls folded into chips between
 * them: what is happening reads as prose, and the evidence is one tap away. Once it has answered,
 * the work folds to one summary line above the answer, which is what the reader came for.
 */
export const DEFAULT_ACTIVITY_PREFERENCES: ActivityPreferences = {
  live: "highlights",
  finished: "collapsed",
  reasoning: "live"
}

export const ACTIVITY_PREFERENCES_STORAGE_KEY = "harness-remote.activity"
/** Bumped when a saved choice needs reading differently. Version 2 added `reasoning: "live"`;
 *  version 3 moved the live default to the agent's notes (`highlights`). */
const ACTIVITY_PREFERENCES_VERSION = 3

function pick<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return allowed.includes(value as T) ? value as T : fallback
}

export function loadActivityPreferences(): ActivityPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(ACTIVITY_PREFERENCES_STORAGE_KEY) || "{}") as Record<string, unknown>
    // Before version 2, "collapsed" was the default and the live view still streamed the newest
    // thought in a clipped box, so readers saw reasoning while it happened. "live" is what that
    // choice looked like; a version-2 "collapsed" is a deliberate choice and stays.
    const version = typeof saved.v === "number" ? saved.v : 1
    const legacyCollapsed = version < 2 && saved.reasoning === "collapsed"
    // Saved before version 3 with both moments still on the old defaults: the reader never chose
    // them, Settings just wrote every field when another one changed. They get today's live default
    // (the finished one did not change).
    const legacyDefaults = version < 3 && saved.live === "latest" && saved.finished === "collapsed"
    return {
      live: legacyDefaults ? DEFAULT_ACTIVITY_PREFERENCES.live : pick(saved.live, LIVE_ACTIVITY_MODES, DEFAULT_ACTIVITY_PREFERENCES.live),
      finished: legacyDefaults ? DEFAULT_ACTIVITY_PREFERENCES.finished : pick(saved.finished, FINISHED_ACTIVITY_MODES, DEFAULT_ACTIVITY_PREFERENCES.finished),
      reasoning: legacyCollapsed ? "live" : pick(saved.reasoning, REASONING_MODES, DEFAULT_ACTIVITY_PREFERENCES.reasoning)
    }
  } catch {
    return { ...DEFAULT_ACTIVITY_PREFERENCES }
  }
}

export function persistActivityPreferences(preferences: ActivityPreferences): void {
  try {
    localStorage.setItem(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ ...preferences, v: ACTIVITY_PREFERENCES_VERSION }))
  } catch {
    /* a private-mode browser keeps the choice for this page only */
  }
  notifyPreferencesChanged()
}

/** The current preferences, following Settings live: a change re-lays out every open transcript. */
export function useActivityPreferences(): ActivityPreferences {
  const [preferences, setPreferences] = useState(loadActivityPreferences)

  useEffect(() => {
    const follow = () => {
      const next = loadActivityPreferences()
      setPreferences((current) => (
        current.live === next.live && current.finished === next.finished && current.reasoning === next.reasoning
          ? current
          : next
      ))
    }
    window.addEventListener(APP_PREFERENCES_CHANGED_EVENT, follow)
    window.addEventListener("storage", follow)
    return () => {
      window.removeEventListener(APP_PREFERENCES_CHANGED_EVENT, follow)
      window.removeEventListener("storage", follow)
    }
  }, [])

  return preferences
}
