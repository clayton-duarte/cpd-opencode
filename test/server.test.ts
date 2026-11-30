import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPreferencesStore, setupPlanBuild } from "../src/index.ts"
import { Agent, type Plugin } from "@opencode/plugin"
import { agents } from "../src/workflow.ts"
import { validatePreferences, type Preferences } from "../src/profiles.ts"

const preferences: Preferences = {
  version: 1,
  defaults: {
    plan: { providerID: "p", id: "plan" }, build: { providerID: "p", id: "build" },
    quick: { providerID: "p", id: "quick" }, deep: { providerID: "p", id: "deep" },
  },
  rules: [],
}
test("independent location stores share authoritative atomic preferences", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cpd-plan-build-test-"))
  try {
    const file = join(directory, "nested", "preferences.json")
    const first = createPreferencesStore(file)
    const second = createPreferencesStore(file)
    assert.equal(await first.read(), null)
    await first.write(preferences)
    assert.deepEqual(await second.read(), preferences)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    await Promise.all([first.write(preferences), second.write(preferences)])
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), preferences)
    await assert.rejects(first.write({ version: 9 }))
    assert.deepEqual(await second.read(), preferences)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

async function adapter(baseSystem?: string, configuredReadRules: any[] = []) {
  let saved = structuredClone(preferences)
  const store = {
    async read() { return structuredClone(saved) },
    async write(value: unknown) { saved = validatePreferences(value); return saved },
  }
  const definitions = new Map<string, any>(["plan", "build"].map(id => [
    id, { ...Agent.Info.default(Agent.ID.make(id)), system: baseSystem },
  ]))
  const tools = new Map<string, any>()
  const hooks = new Map<string, (event: any) => Promise<void>>()
  const sessions = new Map<string, any>()
  const messages = new Map<string, any[]>()
  const storage = new Map<string, any>()
  const requests: any[] = []
  const launches: any[] = []
  const permissionChecks: any[] = []
  let rpc: any
  let failModelID: string | undefined
  let inventory = ["plan", "build", "quick", "deep"].map(id => ({ providerID: "p", id, name: id, enabled: true, variants: [{ id: "high" }] }))
  let waiting: ((result: IteratorResult<any>) => void) | undefined
  let consumed: (() => void) | undefined
  let subscribedTypes: string[] = []
  const registration = { async dispose() {} }
  const context = {
    location: { directory: "/project", project: { canonical: "/canonical" } },
    agent: {
      async transform(callback: any) {
        callback({
          get(id: string) { return definitions.get(id) },
          update(id: string, update: any) {
            const agent = definitions.get(id) ?? {
              ...Agent.Info.default(Agent.ID.make(id)),
              permissions: [...Agent.Info.default(Agent.ID.make(id)).permissions, ...structuredClone(configuredReadRules)],
            }
            update(agent); definitions.set(id, agent)
          },
        })
        return registration
      },
    },
    model: { async list() { return { data: inventory } } },
    storage: {
      async get(key: string) { return structuredClone(storage.get(key)) },
      async set(key: string, value: any) { storage.set(key, structuredClone(value)) },
    },
    permission: {
      async assert(input: any) {
        permissionChecks.push(input)
        for (const resource of input.resources) {
          const effect = permissionDecision(input.sessionID, input.agent, input.action, resource)
          if (effect === "deny") throw new Error(`Permission denied: ${input.action} ${resource}`)
          if (effect === "ask") throw new Error(`Permission approval required: ${input.action} ${resource}`)
        }
      },
    },
    tool: {
      async transform(callback: any) { callback({ add(tool: any) { tools.set(tool.name, tool) } }); return registration },
    },
    rpc: { async register(_contract: any, methods: any) { rpc = methods; return registration } },
    session: {
      async hook(name: string, callback: any) { hooks.set(name, callback); return registration },
      async create(input: any) {
        const id = `session-${sessions.size + 1}`
        const session = { ...structuredClone(input), id, time: { created: 1 }, location: { directory: "/project" } }
        sessions.set(id, session); messages.set(id, []); launches.push(structuredClone(input))
        return session
      },
      async get({ sessionID }: any) { return structuredClone(sessions.get(sessionID)) },
      async context({ sessionID }: any) { return messages.get(sessionID) ?? [] },
      async switchAgent({ sessionID, agent }: any) { sessions.get(sessionID).agent = agent },
      async switchModel({ sessionID, model }: any) {
        if (model.id === failModelID) throw new Error("Model switch failed")
        sessions.get(sessionID).model = structuredClone(model)
      },
      async interrupt({ sessionID }: any) { const session = sessions.get(sessionID); session.time.idle = 100; session.outcome = "interrupted" },
      async wait() {},
      async prompt(input: any) {
        await hooks.get("prompt")!({ ...input, prompt: { text: input.text } })
        requests.push(input)
        const session = sessions.get(input.sessionID)
        if (session.parentID) {
          const event = request(input.sessionID)
          await hooks.get("context")!(event)
          messages.set(input.sessionID, [{ type: "assistant", content: [{ type: "text", text: "Research result" }] }])
          session.outcome = "succeeded"
        }
      },
    },
    event: {
      subscribe({ types, signal }: any) {
        subscribedTypes = types
        signal.addEventListener("abort", () => { waiting?.({ done: true, value: undefined }) }, { once: true })
        return {
          [Symbol.asyncIterator]() { return this },
          next(): Promise<IteratorResult<any>> {
            consumed?.(); consumed = undefined
            return new Promise(resolve => { waiting = resolve })
          },
        }
      },
    },
  }
  function request(sessionID: string) {
    const session = sessions.get(sessionID)
    return {
      sessionID, agent: session.agent, model: structuredClone(session.model),
      system: [{ type: "text", text: "Provider base prompt" }],
      tools: Object.fromEntries(["read", "glob", "grep", "shell", "task", "codemode", "cpd_plan_ready", "cpd_quick", "cpd_deep"].map(id => [
        id, { description: id, input: tools.get(id)?.input ?? {} },
      ])),
    }
  }
  // Test-only ordered-rule evaluator; production delegates enforcement to ctx.permission.assert.
  function permissionDecision(sessionID: string, agent: string, action: string, resource: string) {
    const matches = (pattern: string, value: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`).test(value)
    const rules = [...(definitions.get(agent)?.permissions ?? []), ...(sessions.get(sessionID)?.permissions ?? [])]
    return rules.filter(rule => matches(rule.action, action) && matches(rule.resource, resource)).at(-1)?.effect ?? "ask"
  }
  let cleanup = await setupPlanBuild(context as unknown as Plugin.Context, store)
  return {
    definitions, tools, hooks, sessions, messages, storage, requests, launches, permissionChecks, request, permissionDecision,
    get rpc() { return rpc },
    async cleanup() { await cleanup() },
    async reload() { await cleanup(); cleanup = await setupPlanBuild(context as unknown as Plugin.Context, store) },
    createNative() { return context.session.create({ agent: "build", model: preferences.defaults.build }) },
    failModel(id: string) { failModelID = id },
    sendPrompt(sessionID: string) { return context.session.prompt({ sessionID, text: "Manual request" }) },
    get subscribedTypes() { return subscribedTypes },
    addInventory(id: string) { inventory.push({ providerID: "p", id, name: id, enabled: true, variants: [{ id: "high" }] }) },
    removeInventory(id: string) { inventory = inventory.filter(model => model.id !== id) },
    async emit(type: string, sessionID: string) {
      await new Promise<void>(resolve => {
        consumed = resolve
        waiting!({ done: false, value: { type, location: { directory: "/project" }, data: { sessionID } } })
      })
    },
    async launch(role: "quick" | "deep", sessionID: string) {
      return tools.get(`cpd_${role}`).execute({ prompt: "Investigate this question" }, {
        sessionID, agent: sessions.get(sessionID).agent, messageID: "message", id: "call",
        signal: new AbortController().signal,
      })
    },
  }
}

for (const baseSystem of [undefined, "Configured base system"]) test(`primary prompt preserved when system is ${baseSystem ?? "undefined"}`, async () => {
  const f = await adapter(baseSystem)
  try {
    assert.equal(f.definitions.get(agents.plan).system, baseSystem)
    assert.equal(f.definitions.get(agents.build).system, baseSystem)
    assert.deepEqual(f.definitions.get(agents.plan).permissions, f.definitions.get("plan").permissions)
    const { sessionID } = await f.rpc.newPlan({})
    const event = f.request(sessionID)
    await f.hooks.get("context")!(event)
    assert.equal(event.system[0].text, "Provider base prompt")
    assert.match(event.system[1].text, /bounded targeted/)
    assert.match(f.definitions.get(agents.quick).description, /Bounded, targeted/)
    assert.match(f.definitions.get(agents.deep).description, /Complex.*synthesis/)
  } finally { await f.cleanup() }
})
test("affected-operation validation and settings writes do not mutate existing primary", async () => {
  const f = await adapter()
  try {
    f.removeInventory("deep")
    const { sessionID } = await f.rpc.newPlan({})
    assert.deepEqual(f.launches[0].model, preferences.defaults.plan)
    const changed = structuredClone(preferences)
    changed.defaults.plan.id = "new-plan"
    changed.defaults.quick.id = "new-quick"
    f.addInventory("new-plan"); f.addInventory("new-quick")
    const settings = await f.rpc.saveSettings({ preferences: changed })
    assert.deepEqual(settings.models.find((model: any) => model.id === "quick").variants, ["high"])
    assert.deepEqual(f.sessions.get(sessionID).model, preferences.defaults.plan)
    await assert.rejects(f.launch("deep", sessionID), /Unavailable/)
    assert.equal(f.launches.length, 1)
    assert.equal((await f.launch("quick", sessionID)).content, "Research result")
    assert.equal(f.launches[1].model.id, "new-quick")
  } finally { await f.cleanup() }
})
test("helper launch is pinned across unrelated new conversations and cannot recursively delegate", async () => {
  const f = await adapter()
  try {
    const first = await f.rpc.newPlan({})
    await f.launch("quick", first.sessionID)
    const childID = "session-2"
    const changed = structuredClone(preferences)
    changed.defaults.quick.id = "other-quick"
    f.addInventory("other-quick")
    await f.rpc.saveSettings({ preferences: changed })
    await f.rpc.newPlan({})
    const event = f.request(childID)
    await f.hooks.get("context")!(event)
    assert.equal(event.model.id, "quick")
    assert.deepEqual(Object.keys(event.tools), ["read", "glob", "grep"])
    assert.ok(f.definitions.get(agents.quick).permissions.some((rule: any) => rule.action === "edit" && rule.effect === "deny"))
    await assert.rejects(f.launch("deep", childID), /managed primary/)
    assert.equal(f.permissionChecks.length, 1)
    event.model = { providerID: "other", id: "wrong" }
    await assert.rejects(f.hooks.get("context")!(event), /launch selection/)
  } finally { await f.cleanup() }
})
for (const outcome of ["succeeded", "failed", "interrupted"]) test(`adapter outcome subscription reconciles planner ${outcome}`, async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    const session = f.sessions.get(sessionID)
    session.time.busy = 10
    const event = f.request(sessionID)
    await f.hooks.get("context")!(event)
    const revision = (event.tools.cpd_plan_ready.input as any).properties.revision.const
    await f.tools.get("cpd_plan_ready").execute({ revision }, { sessionID, agent: agents.plan })
    assert.equal((await f.rpc.getState({ sessionID })).phase, "planning")
    session.time.idle = 20; session.outcome = outcome
    assert.deepEqual(f.subscribedTypes, ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"])
    await f.emit(`session.execution.${outcome}`, sessionID)
    assert.equal((await f.rpc.getState({ sessionID })).phase, outcome === "succeeded" ? "ready" : "planning")
    assert.equal(f.storage.get(`workflow/${sessionID}`).pending, undefined)
  } finally { await f.cleanup() }
})
test("Start Plan accepts only bookkeeping-only native history, not real conversation work", async () => {
  const f = await adapter()
  try {
    const native = await f.createNative()
    f.messages.set(native.id, [{ type: "model-switched" }, { type: "agent-switched" }, { type: "location-switched" }])
    assert.equal((await f.rpc.startPlan({ sessionID: native.id })).phase, "planning")
    const nonempty = await f.createNative()
    f.messages.set(nonempty.id, [{ type: "model-switched" }, { type: "user", text: "Existing task" }])
    await assert.rejects(f.rpc.startPlan({ sessionID: nonempty.id }), /empty/)
    assert.equal(f.sessions.get(nonempty.id).agent, "build")
  } finally { await f.cleanup() }
})
test("adapter reload restores managed sessions, revokes ready signals and preserves Build duplicate guard", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    async function finishPlan(execution: number) {
      const session = f.sessions.get(sessionID)
      session.time.busy = execution
      const event = f.request(sessionID)
      await f.hooks.get("context")!(event)
      const revision = (event.tools.cpd_plan_ready.input as any).properties.revision.const
      await f.tools.get("cpd_plan_ready").execute({ revision }, { sessionID, agent: agents.plan })
      session.time.idle = execution + 1; session.outcome = "succeeded"
      await f.emit("session.execution.succeeded", sessionID)
    }
    await finishPlan(10)
    assert.equal((await f.rpc.getState({ sessionID })).phase, "ready")
    await f.reload()
    assert.equal((await f.rpc.getState({ sessionID })).phase, "planning")
    await finishPlan(20)
    assert.equal((await f.rpc.implement({ sessionID })).phase, "building")
    assert.deepEqual(f.sessions.get(sessionID).model, preferences.defaults.build)
    assert.equal(f.requests.length, 1)
    await f.reload()
    assert.equal((await f.rpc.getState({ sessionID })).phase, "building")
    await f.rpc.implement({ sessionID })
    assert.equal(f.requests.length, 1)
  } finally { await f.cleanup() }
})
test("a subagent deny prevents both helper creation and prompt admission", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    f.sessions.get(sessionID).permissions = [{ action: "subagent", resource: agents.quick, effect: "deny" }]
    await assert.rejects(f.launch("quick", sessionID), /Permission denied: subagent/)
    assert.equal(f.launches.length, 1)
    assert.equal(f.requests.length, 0)
    assert.equal(f.permissionChecks[0].action, "subagent")
    assert.deepEqual(f.permissionChecks[0].resources, [agents.quick])
  } finally { await f.cleanup() }
})
test("helper keeps sensitive-read rules and an independent parent session-policy snapshot", async () => {
  const f = await adapter(undefined, [{ action: "read", resource: "secrets/*", effect: "deny" }])
  try {
    const { sessionID } = await f.rpc.newPlan({})
    const rules = [
      { action: "read", resource: "restricted/*", effect: "deny" },
      { action: "edit", resource: "/primary-checkout/*", effect: "deny" },
    ]
    f.sessions.get(sessionID).permissions = rules
    await f.launch("quick", sessionID)
    const childID = "session-2"
    assert.deepEqual(f.launches[1].permissions, rules)
    assert.deepEqual(f.sessions.get(childID).permissions, rules)
    assert.equal(f.permissionDecision(childID, agents.quick, "read", ".env"), "ask")
    assert.equal(f.permissionDecision(childID, agents.quick, "read", "secrets/token"), "deny")
    assert.equal(f.permissionDecision(childID, agents.quick, "read", "restricted/private"), "deny")
    assert.equal(f.permissionDecision(childID, agents.quick, "read", "src/index.ts"), "allow")
    for (const action of ["edit", "shell", "subagent", "execute"]) {
      assert.equal(f.permissionDecision(childID, agents.quick, action, "*"), "deny")
    }
    rules[0].resource = "somewhere-else/*"
    assert.equal(f.permissionDecision(childID, agents.quick, "read", "restricted/private"), "deny")
  } finally { await f.cleanup() }
})
test("adapter Start Plan model failure restores native selection and blocks manual prompts after reload", async () => {
  const f = await adapter()
  try {
    const native = await f.createNative()
    f.failModel("plan")
    const state = await f.rpc.startPlan({ sessionID: native.id })
    assert.match(state.error, /Model switch failed.*blocked/)
    assert.equal(f.sessions.get(native.id).agent, "build")
    assert.deepEqual(f.sessions.get(native.id).model, preferences.defaults.build)
    await assert.rejects(f.sendPrompt(native.id), /blocked/)
    await f.reload()
    await assert.rejects(f.sendPrompt(native.id), /blocked/)
    assert.equal(f.requests.length, 0)
  } finally { await f.cleanup() }
})
