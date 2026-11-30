import { test } from "node:test"
import assert from "node:assert/strict"
import { completePreferences, draftFrom, effortOptions, errorMessage, modelKey, modelOptions, recoveryAction, selectEffort, selectModel, settingsConnection, workflowAction, workflowWarning } from "../src/gui-state.ts"

const model = { providerID: "provider", id: "model" }

test("planning has no inert action pill; ready, build and unmanaged retain their actions", () => {
  assert.equal(workflowAction("planning"), undefined)
  assert.equal(workflowAction("ready"), "implement")
  assert.equal(workflowAction("building"), "backToPlan")
  assert.equal(workflowAction("unmanaged"), "newPlan")
})

test("global Settings can load and save without a mounted conversation", async () => {
  const calls: unknown[] = []
  const client = {
    async getSettings(options?: unknown) { calls.push(["load", options]); return { preferences: null, models: [] } },
    async saveSettings(preferences: unknown, options?: unknown) { calls.push(["save", preferences, options]) },
  }
  const connection = settingsConnection(undefined, () => client)
  assert.equal(connection.name, "Desktop server")
  await connection.client().getSettings(connection.options)
  await connection.client().saveSettings({ version: 1 }, connection.options)
  assert.deepEqual(calls, [["load", undefined], ["save", { version: 1 }, undefined]])
})

test("Settings pins a remote server/location and reads its refreshed client", () => {
  const desktop = { id: "desktop" }
  const server = { name: "Remote", client: { id: "remote-before-reconnect" } }
  const session = { server, location: { directory: "/work/repo" } }
  const connection = settingsConnection(session, () => desktop)
  assert.equal(connection.client().id, "remote-before-reconnect")
  assert.deepEqual(connection.options, { location: session.location })
  server.client = { id: "remote-after-reconnect" }
  assert.equal(connection.client().id, "remote-after-reconnect")
  assert.equal(connection.name, "Remote")
})

test("global Settings uses the current Desktop client after reconnection", () => {
  let client = { id: "before" }
  const connection = settingsConnection(undefined, () => client)
  client = { id: "after" }
  assert.equal(connection.client().id, "after")
})

test("RPC errors expose actionable messages instead of object coercion", () => {
  assert.equal(errorMessage(new Error("Could not connect")), "Could not connect")
  assert.equal(errorMessage({ _tag: "RpcError", type: "rpc.internal_error", message: "Configure Plan & Build models first." }), "Configure Plan & Build models first.")
  assert.equal(errorMessage({ error: { message: "The plan is not ready." } }), "The plan is not ready.")
  assert.equal(errorMessage({ cause: { message: "Server unavailable" } }), "Server unavailable")
  assert.equal(errorMessage("Request cancelled"), "Request cancelled")
  const cyclic: Record<string, unknown> = { requestHeaders: { Authorization: "private" } }
  cyclic.cause = cyclic
  assert.match(errorMessage(cyclic), /Check the server connection/)
  assert.ok(!errorMessage(cyclic).includes("private"))
})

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

test("model inventory contains one entry per model, separate from effort", () => {
  const options = modelOptions([{ ...model, name: "Model", variants: ["fast", "deep"] }])
  assert.equal(options.length, 1)
  assert.deepEqual(options[0].ref, model)
  assert.equal(modelKey(model), modelKey({ ...model, variant: "deep" }))
  assert.notEqual(modelKey({ providerID: "a/b", id: "c" }), modelKey({ providerID: "a", id: "b/c" }))
})

test("unavailable models stay visible without mixing effort into the model picker", () => {
  const current = { ...model, variant: "removed" }
  const options = modelOptions([], current)
  assert.equal(options[0].value, modelKey(current))
  assert.equal(options[0].unavailable, true)
  assert.match(options[0].label, /Unavailable/)
  assert.equal(modelOptions([], current).length, 1)
  assert.equal(modelOptions([{ ...model, name: "Model" }], current)[0].unavailable, false)
  assert.deepEqual(modelOptions([]), [])
})

test("effort starts with provider default and only lists this model's variants", () => {
  const inventory = [{ ...model, name: "Model", variants: ["low", "high"] },
    { providerID: "other", id: "model", name: "Other", variants: ["max"] }]
  assert.deepEqual(effortOptions(inventory, model).map((option) => option.value), ["", "low", "high"])
  assert.equal(effortOptions(inventory, model)[0].label, "Provider default")
  assert.deepEqual(effortOptions([], model), [{ value: "", label: "Provider default", unavailable: false }])
})

test("explicit saved effort is preserved and unavailable effort is never silently removed", () => {
  const selected = { ...model, variant: "removed" }
  assert.deepEqual(selectModel(selected, model), selected)
  assert.deepEqual(effortOptions([{ ...model, name: "Model", variants: ["low"] }], selected).at(-1),
    { value: "removed", label: "Unavailable: removed", unavailable: true })
})

test("choosing a model or provider default saves no effort override", () => {
  const selected = { ...model, variant: "high" }
  const other = { providerID: "other", id: "model", variant: "max" }
  assert.deepEqual(selectModel(selected, other), { providerID: "other", id: "model" })
  assert.deepEqual(selectModel(undefined, model), model)
  assert.deepEqual(selectEffort(selected, ""), model)
  assert.equal(Object.hasOwn(selectEffort(selected, "")!, "variant"), false)
  assert.deepEqual(selectEffort(model, "low"), { ...model, variant: "low" })
  assert.equal(selectModel(selected, undefined), undefined)
  assert.equal(selectEffort(undefined, "high"), undefined)
  const draft = draftFrom(null)
  draft.defaults = { plan: model, build: model, quick: model, deep: model }
  assert.ok(!JSON.stringify(completePreferences(draft)).includes("variant"))
})
