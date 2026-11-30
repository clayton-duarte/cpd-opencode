import { test } from "node:test"
import assert from "node:assert/strict"
import { completePreferences, draftFrom, modelKey, modelOptions, recoveryAction, workflowWarning } from "../src/gui-state.ts"

const model = { providerID: "provider", id: "model" }

test("failed Start Plan remains recoverable in planning after reload", () => {
  const failedStartPlan = {
    phase: "planning", recoveryRequired: true, busy: false,
    error: "Could not select the planning model. Recover Plan to retry.",
  }
  const reloaded = structuredClone(failedStartPlan)
  assert.equal(recoveryAction(reloaded)?.label, "Recover Plan")
  assert.match(recoveryAction(reloaded)!.title, /without submitting a prompt or undoing changes/)
  assert.equal(workflowWarning(reloaded)?.title, reloaded.error)
})

test("busy recovery explicitly interrupts work regardless of phase", () => {
  for (const phase of ["unmanaged", "planning", "ready", "building"]) {
    const view = { phase, recoveryRequired: true, busy: true }
    assert.equal(recoveryAction(view)?.label, "Stop work and recover Plan")
  }
})

test("ordinary phases have no recovery override and clearing the flag restores normal display", () => {
  for (const phase of ["unmanaged", "planning", "ready", "building"]) {
    const view = { phase, recoveryRequired: false, busy: false }
    assert.equal(recoveryAction(view), undefined)
    const blocked = { ...view, recoveryRequired: true }
    assert.ok(recoveryAction(blocked))
    blocked.recoveryRequired = false
    assert.equal(recoveryAction(blocked), undefined)
  }
})

test("workflow failures remain visible in refreshed state, independent of phase recovery controls", () => {
  const failed = { phase: "building", error: "Model unavailable. Choose another implementation model." }
  const warning = workflowWarning(failed)
  assert.equal(warning?.title, failed.error)
  assert.equal(warning?.tone, "warning")
  // A new response object after reload/focus must retain the same warning.
  assert.deepEqual(workflowWarning(structuredClone(failed)), warning)
  const planning = { ...failed, phase: "planning" }
  assert.deepEqual(workflowWarning(planning), warning)
  assert.equal(workflowWarning(undefined), undefined)
  assert.equal(workflowWarning({}), undefined)
  assert.equal(workflowWarning({ error: "" }), undefined)
})

test("new settings require four deliberate choices, without inventory fallback", () => {
  const draft = draftFrom(null)
  assert.deepEqual(draft.defaults, {})
  assert.equal(completePreferences(draft), undefined)
  draft.defaults = { plan: model, build: model, quick: model }
  assert.equal(completePreferences(draft), undefined)
  draft.defaults.deep = model
  assert.deepEqual(completePreferences(draft)?.defaults, draft.defaults)
})

test("draft edits do not mutate server preferences; inherited roles remain absent", () => {
  const preferences = {
    version: 1 as const,
    defaults: { plan: model, build: model, quick: model, deep: model },
    rules: [{ id: "folder", kind: "folder" as const, path: "/work", models: {} }],
  }
  const draft = draftFrom(preferences)
  draft.defaults.plan!.id = "changed"
  draft.rules[0].path = "/other"
  assert.equal(preferences.defaults.plan.id, "model")
  assert.equal(preferences.rules[0].path, "/work")
  assert.deepEqual(completePreferences(draft)?.rules[0].models, {})
})

test("inventory includes base model and exact variants with unambiguous keys", () => {
  const options = modelOptions([{ ...model, name: "Model", variants: ["fast", "deep"] }])
  assert.equal(options.length, 3)
  assert.deepEqual(options.map(({ ref }) => ref.variant), [undefined, "fast", "deep"])
  assert.equal(new Set(options.map(({ value }) => value)).size, 3)
  assert.notEqual(modelKey({ providerID: "a/b", id: "c" }), modelKey({ providerID: "a", id: "b/c" }))
})

test("unavailable models and variants stay visible rather than silently falling back", () => {
  const current = { ...model, variant: "removed" }
  const options = modelOptions([{ ...model, name: "Model" }], current)
  assert.equal(options[0].value, modelKey(current))
  assert.equal(options[0].unavailable, true)
  assert.match(options[0].label, /Unavailable/)
  assert.equal(modelOptions([], current).length, 1)
  assert.deepEqual(modelOptions([]), [])
})
