import { loadNotificationPreferences } from "./notification-preferences"
import type { SessionStatus } from "./types"

/**
 * One sound when a turn started from this device ends.
 *
 * The code that sends prompts, stops a turn and reads statuses calls in here directly. This used to
 * watch request URLs instead, so when the prompt route was renamed the sound went silent without any
 * error, and the desktop app, whose requests go through Electron's main process, was never seen.
 */
const WORKING_STATES = new Set(["busy", "retry", "waiting", "listening"])

/** Sessions with a turn sent from here, and whether they were seen working since that prompt. */
const armed = new Map<string, boolean>()
let element: HTMLAudioElement | undefined

/** The audio element, or nothing when the user turned the sound off in Settings → Notifications. */
function completionAudio(): HTMLAudioElement | undefined {
  if (typeof Audio === "undefined" || !loadNotificationPreferences().sound) return undefined
  return element ??= new Audio(`${import.meta.env.BASE_URL}audio/staplebops-01.aac`)
}

/**
 * Start the element muted while the Send gesture is still active, then rewind it. Browsers and
 * WebViews only let a later, gesture-less playback through on an element a gesture already started.
 */
export function primeCompletionAudio(): void {
  const audio = completionAudio()
  if (!audio) return
  audio.muted = true
  audio.currentTime = 0
  void audio.play().then(() => {
    audio.pause()
    audio.currentTime = 0
  }).catch(() => undefined).then(() => { audio.muted = false })
}

function playCompletion(): void {
  const audio = completionAudio()
  if (!audio) return
  audio.muted = false
  audio.currentTime = 0
  // Best effort: a refused playback must never interfere with Session state.
  void audio.play().catch(() => undefined)
}

/** The daemon accepted a prompt for this Session: its next working-to-idle edge plays the sound. */
export function armCompletionAudio(sessionID: string): void {
  armed.set(sessionID, false)
}

export function cancelCompletionAudio(sessionID: string): void {
  armed.delete(sessionID)
}

/**
 * Feed one `/session/status` read. Returns the Sessions it completed, which is what lets a test check
 * the timing rules without hearing anything.
 *
 * An idle status counts only after a working one: a read that lands before the harness has picked the
 * prompt up still says idle, and playing there would be a sound at send time.
 * shortcut: while live events are down, a turn shorter than the polling interval is never seen
 * working and plays nothing; use the prompt response as proof of work if that matters in practice.
 */
export function observeCompletionStatuses(statuses: Record<string, SessionStatus>): string[] {
  const completed: string[] = []
  for (const [sessionID, sawWorking] of armed) {
    const status = statuses[sessionID]
    if (!status) continue
    if (WORKING_STATES.has(status.type)) {
      armed.set(sessionID, true)
      continue
    }
    if (!sawWorking) continue
    armed.delete(sessionID)
    completed.push(sessionID)
  }
  if (completed.length) playCompletion()
  return completed
}

export function resetCompletionAudioForTests(): void {
  armed.clear()
}
