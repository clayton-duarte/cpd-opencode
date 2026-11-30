import { test } from "node:test"
import assert from "node:assert/strict"
import { completePreferences, draftFrom, modelKey, modelOptions } from "../src/gui-state.ts"

const model = { providerID: "provider", id: "model" }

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
