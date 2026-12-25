import assert from "node:assert/strict"
import test from "node:test"

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => store.has(key) ? store.get(key) : null,
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key)
}
const { ACTIVITY_PREFERENCES_STORAGE_KEY, loadActivityPreferences } = await import("./activity-preferences.ts")

test("defaults keep the agent's notes on screen and open a thought while it streams", () => {
  store.clear()
  assert.deepEqual(loadActivityPreferences(), { live: "highlights", finished: "highlights", reasoning: "live" })
})

test("old defaults written by Settings move to the new ones; real choices stay", () => {
  store.set(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ live: "latest", finished: "collapsed", reasoning: "expanded", v: 2 }))
  assert.deepEqual(loadActivityPreferences(), { live: "highlights", finished: "highlights", reasoning: "expanded" })
  store.set(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ live: "latest", finished: "expanded", reasoning: "live", v: 2 }))
  assert.deepEqual(loadActivityPreferences(), { live: "latest", finished: "expanded", reasoning: "live" })
  store.set(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ live: "latest", finished: "collapsed", reasoning: "live", v: 3 }))
  assert.deepEqual(loadActivityPreferences(), { live: "latest", finished: "collapsed", reasoning: "live" })
})

test("a collapsed choice saved before live existed keeps the live view it used to give", () => {
  store.set(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ live: "highlights", finished: "collapsed", reasoning: "collapsed" }))
  assert.equal(loadActivityPreferences().reasoning, "live")
  assert.equal(loadActivityPreferences().live, "highlights")
})

test("a collapsed choice made since then is kept", () => {
  store.set(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ live: "latest", finished: "collapsed", reasoning: "collapsed", v: 2 }))
  assert.equal(loadActivityPreferences().reasoning, "collapsed")
  assert.equal(loadActivityPreferences().live, "highlights")
  store.set(ACTIVITY_PREFERENCES_STORAGE_KEY, JSON.stringify({ reasoning: "hidden" }))
  assert.equal(loadActivityPreferences().reasoning, "hidden")
})
