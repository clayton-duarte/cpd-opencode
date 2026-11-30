import { test } from "node:test"
import assert from "node:assert/strict"
import { completePreferences, createSettingsEditor, draftFrom, effortOptions, errorMessage, initialSettingsServer, modelKey, modelOptions, recoveryAction, selectEffort, selectModel, settingsConnection, settingsError, workflowAction, workflowWarning } from "../src/gui-state.ts"
import type { Settings } from "../src/rpc.ts"

const model = { providerID: "provider", id: "model" }

test("planning has no inert action pill; ready, build and unmanaged retain their actions", () => {
  assert.equal(workflowAction("planning"), undefined)
  assert.equal(workflowAction("ready"), "implement")
  assert.equal(workflowAction("building"), "backToPlan")
  assert.equal(workflowAction("unmanaged"), "newPlan")
})

test("Settings defaults to Desktop builtin without a conversation, not the first remote", async () => {
  const calls: unknown[] = []
  const client = {
    async getSettings(options?: unknown) { calls.push(["load", options]); return { preferences: null, models: [] } },
    async saveSettings(preferences: unknown, options?: unknown) { calls.push(["save", preferences, options]) },
  }
  const desktop = { id: "desktop", name: "Desktop server", builtin: true, connected: true, client }
  const remote = { ...desktop, id: "home", name: "Home", builtin: false }
  const servers = { list: () => ["home", "desktop"], get: (id: string) => id === "desktop" ? desktop : remote }
  const connection = settingsConnection(servers, initialSettingsServer(servers))
  assert.equal(connection.name, desktop.name)
  await connection.client().getSettings(connection.options)
  await connection.client().saveSettings({ version: 1 }, connection.options)
  assert.deepEqual(calls, [["load", undefined], ["save", { version: 1 }, undefined]])
})

test("Settings starts on the mounted remote, pins its ID and uses its refreshed client/default location", () => {
  const server = { id: "home", name: "Remote", builtin: false, connected: true, client: { id: "remote-before-reconnect" } }
  const servers = { list: () => ["home"], get: (id: string) => id === "home" ? server : undefined }
  const session = { server, location: { directory: "/work/repo" } }
  const connection = settingsConnection(servers, initialSettingsServer(servers, session))
  assert.equal(connection.client().id, "remote-before-reconnect")
  assert.equal(connection.options, undefined)
  server.client = { id: "remote-after-reconnect" }
  assert.equal(connection.client().id, "remote-after-reconnect")
  assert.equal(connection.name, "Remote")
})

test("a remote can be selected without a conversation; existing draft target never follows selection", () => {
  const desktop = { id: "desktop", name: "Desktop", builtin: true, connected: true, client: { id: "local" } }
  let remote = { ...desktop, id: "home", name: "Home", builtin: false, client: { id: "remote" } }
  const servers = { list: () => ["desktop", "home"], get: (id: string) => id === "home" ? remote : desktop }
  const desktopDraftTarget = settingsConnection(servers, initialSettingsServer(servers))
  const homeDraftTarget = settingsConnection(servers, "home")
  assert.equal(homeDraftTarget.client().id, "remote")
  remote = { ...remote, client: { id: "remote-after-reconnect" } }
  assert.equal(homeDraftTarget.client().id, "remote-after-reconnect")
  assert.equal(desktopDraftTarget.client().id, "local")
})

test("offline, removed and absent builtin servers never fall back to another machine", () => {
  const server = { id: "home", name: "Home", builtin: false, connected: false, client: { id: "remote" } }
  let configured = true
  const servers = { list: () => ["home"], get: () => configured ? server : undefined }
  assert.equal(initialSettingsServer(servers), undefined)
  const connection = settingsConnection(servers, "home")
  assert.equal(connection.connected, false)
  assert.throws(() => connection.client(), /Home is offline.*Settings > Servers/)
  configured = false
  assert.throws(() => connection.client(), /no longer configured/)
  assert.throws(() => settingsConnection(servers, undefined).client(), /no longer configured/)
})

test("missing remote RPC errors explain installing the plugin on that server, with no local fallback", () => {
  const message = settingsError("Home", { type: "rpc.method_not_found", message: "Unknown RPC method" })
  assert.match(message, /Home: Unknown RPC method/)
  assert.match(message, /installed and enabled in this server's global OpenCode configuration/)
  assert.match(message, /No other server was used/)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function settings(id: string): Settings {
  const ref = { providerID: id, id: "model" }
  return {
    preferences: { version: 1, defaults: { plan: ref, build: ref, quick: ref, deep: ref }, rules: [] },
    models: [{ ...ref, name: id }],
  }
}

function editorFixture() {
  const calls: Array<[string, string, unknown?]> = []
  const desktop = { id: "desktop", name: "Local Mac", builtin: true, connected: true, client: { id: "desktop" } }
  const home = { ...desktop, id: "home", name: "homeserver", builtin: false, client: { id: "home" } }
  const registered = new Map([["desktop", desktop], ["home", home]])
  const servers = { list: () => [...registered.keys()], get: (id: string) => registered.get(id) }
  const rpc = {
    async read(client: { id: string }) { calls.push(["read", client.id]); return settings(client.id) },
    async write(client: { id: string }, preferences: Settings["preferences"]) {
      calls.push(["write", client.id, structuredClone(preferences)])
      return { ...settings(client.id), preferences }
    },
  }
  const editor = createSettingsEditor(servers, initialSettingsServer(servers), rpc, () => {})
  return { editor, rpc, calls, home, registered }
}

test("delayed old-server settings never populate the new server's draft or inventory", async () => {
  const { editor, rpc, calls } = editorFixture()
  const old = deferred<Settings>()
  const read = rpc.read
  rpc.read = (client) => client.id === "desktop" ? old.promise : read(client)
  const loadingOld = editor.load()
  await editor.select("home", async () => assert.fail("clean switch must not ask"))
  assert.equal(editor.state.serverID, "home")
  assert.equal(editor.state.draft?.defaults.plan?.providerID, "home")
  old.resolve(settings("desktop"))
  await loadingOld
  assert.equal(editor.state.draft?.defaults.plan?.providerID, "home")
  assert.equal(editor.state.inventory[0].providerID, "home")
  assert.deepEqual(calls, [["read", "home"]])
})

test("late old-server failure cannot replace the new server's status", async () => {
  const { editor, rpc } = editorFixture()
  const old = deferred<Settings>()
  const read = rpc.read
  rpc.read = (client) => client.id === "desktop" ? old.promise : read(client)
  const loadingOld = editor.load()
  await editor.select("home", async () => true)
  old.reject(new Error("old server disconnected"))
  await loadingOld
  assert.equal(editor.state.error, "")
  assert.equal(editor.state.loading, false)
  assert.equal(editor.state.serverID, "home")
})

test("old response cannot stop the new server's pending load or expose its models", async () => {
  const { editor, rpc } = editorFixture()
  const old = deferred<Settings>()
  const current = deferred<Settings>()
  rpc.read = (client) => client.id === "desktop" ? old.promise : current.promise
  const loadingOld = editor.load()
  const switching = editor.select("home", async () => true)
  old.resolve(settings("desktop"))
  await loadingOld
  assert.equal(editor.state.serverID, "home")
  assert.equal(editor.state.loading, true)
  assert.equal(editor.state.draft, undefined)
  assert.equal(editor.state.inventory.length, 0)
  current.resolve(settings("home"))
  await switching
  assert.equal(editor.state.loading, false)
  assert.equal(editor.state.inventory[0].providerID, "home")
})

test("cancelled dirty switch keeps the draft; confirmed switch discards it rather than copying it", async () => {
  const { editor, calls } = editorFixture()
  await editor.load()
  editor.edit((draft) => ({ ...draft, defaults: { ...draft.defaults, plan: { providerID: "desktop", id: "edited" } } }))
  const draft = structuredClone(editor.state.draft)
  const answer = deferred<boolean>()
  const switching = editor.select("home", async (name) => {
    assert.equal(name, "Local Mac")
    return answer.promise
  })
  assert.equal(editor.state.switching, true)
  await editor.save() // No save while a discard confirmation is outstanding.
  answer.resolve(false)
  await switching
  assert.equal(editor.state.serverID, "desktop")
  assert.deepEqual(editor.state.draft, draft)
  assert.equal(editor.dirty(), true)
  assert.deepEqual(calls, [["read", "desktop"]])
  await editor.select("home", async () => true)
  assert.equal(editor.state.draft?.defaults.plan?.providerID, "home")
  assert.equal(editor.dirty(), false)
  assert.deepEqual(calls, [["read", "desktop"], ["read", "home"]])
})

test("pending save keeps its captured server and blocks tab switching until it finishes", async () => {
  const { editor, rpc, calls, home } = editorFixture()
  await editor.select("home", async () => true)
  editor.edit((draft) => ({ ...draft, defaults: { ...draft.defaults, plan: { providerID: "home", id: "edited" } } }))
  const saved = deferred<Settings>()
  rpc.write = async (client, preferences) => {
    calls.push(["write", client.id, structuredClone(preferences)])
    return saved.promise
  }
  const saving = editor.save()
  assert.equal(editor.state.saving, true)
  home.client = { id: "home-after-reconnect" }
  await editor.select("desktop", async () => assert.fail("switch must be blocked during save"))
  assert.equal(editor.state.serverID, "home")
  assert.equal(calls[1][1], "home")
  assert.equal((calls[1][2] as NonNullable<Settings["preferences"]>).defaults.plan.id, "edited")
  saved.resolve(settings("home"))
  await saving
  assert.equal(editor.state.saved, true)
  assert.equal(editor.state.saving, false)
  await editor.select("desktop", async () => true)
  assert.equal(editor.state.serverID, "desktop")
  assert.equal(calls.filter(([method]) => method === "write").length, 1)
})

test("reconnect preserves an unsaved remote draft and the next save reads the same ID's current client", async () => {
  const { editor, home, calls } = editorFixture()
  await editor.select("home", async () => true)
  editor.edit((draft) => ({ ...draft, defaults: { ...draft.defaults, plan: { providerID: "home", id: "edited" } } }))
  home.connected = false
  await editor.save()
  assert.match(editor.state.error, /homeserver is offline.*Reconnect/)
  assert.equal(editor.dirty(), true)
  assert.equal(calls.length, 1)
  home.client = { id: "home-reconnected" }
  home.connected = true
  await editor.save()
  assert.equal(calls[1][0], "write")
  assert.equal(calls[1][1], "home-reconnected")
  assert.equal(editor.state.draft?.defaults.plan?.id, "edited")
  await editor.load()
  assert.equal(calls[2][1], "home-reconnected")
})

test("offline, missing and plugin-less remote tabs show actionable errors without reading Desktop", async () => {
  for (const failure of ["offline", "removed", "plugin"] as const) {
    const { editor, home, registered, rpc, calls } = editorFixture()
    if (failure === "offline") home.connected = false
    if (failure === "removed") registered.delete("home")
    if (failure === "plugin") rpc.read = async (client) => {
      calls.push(["read", client.id])
      throw { type: "rpc.method_not_found", message: "Unknown RPC method" }
    }
    await editor.select("home", async () => true)
    assert.equal(editor.state.serverID, "home")
    assert.equal(editor.state.draft, undefined)
    assert.deepEqual(editor.state.inventory, [])
    assert.match(editor.state.error, /No other server was used/)
    assert.match(editor.state.error, failure === "offline" ? /Reconnect/ : failure === "removed" ? /no longer configured/ : /plugin is installed and enabled/)
    assert.ok(!calls.some(([, client]) => client === "desktop"))
  }
})

test("disposing Settings ignores a pending load", async () => {
  const { editor, rpc } = editorFixture()
  const pending = deferred<Settings>()
  rpc.read = () => pending.promise
  const loading = editor.load()
  editor.dispose()
  pending.resolve(settings("desktop"))
  await loading
  assert.equal(editor.state.draft, undefined)
})

test("disposing Settings during a discard confirmation cannot select or load another server", async () => {
  const { editor, calls } = editorFixture()
  await editor.load()
  editor.edit((draft) => ({ ...draft, defaults: {} }))
  const answer = deferred<boolean>()
  const switching = editor.select("home", async () => answer.promise)
  editor.dispose()
  answer.resolve(true)
  await switching
  assert.equal(editor.state.serverID, "desktop")
  assert.deepEqual(calls, [["read", "desktop"]])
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
