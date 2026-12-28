import assert from "node:assert/strict"
import test from "node:test"
import { fingerprint, reuseList } from "./workspace-runtime-merge.ts"

test("two empty lists do not churn identity", () => {
  const previous = []
  assert.equal(reuseList(previous, []), previous)
})

test("reuseList keeps identity for structurally equal lists only", () => {
  const previous = [{ id: "one", label: "OpenCode" }]
  assert.equal(reuseList(previous, [{ id: "one", label: "OpenCode" }]), previous)
  const changed = [{ id: "one", label: "OpenCode 2" }]
  assert.equal(reuseList(previous, changed), changed)
})

test("fingerprint is cached per object and handles nullish snapshots", () => {
  const value = { a: 1 }
  assert.equal(fingerprint(value), fingerprint(value))
  assert.equal(fingerprint(null), "null")
  assert.equal(fingerprint(undefined), "undefined")
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }))
})
