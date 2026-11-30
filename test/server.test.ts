import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { OpenCode } from "@opencode/client"
import { assertNativeSubagentSchema, createPreferencesStore, setupPlanBuild } from "../src/index.ts"
import { Agent, Model, type Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { agents } from "../src/workflow.ts"
import { validatePreferences, type Preferences } from "../src/profiles.ts"
import { PlanBuild } from "../src/rpc.ts"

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

const nativeInput = {
  type: "object",
  properties: Object.fromEntries(["agent", "description", "prompt", "model", "sessionID"].map(key => [key, { type: "string" }])),
  required: ["agent", "description", "prompt"],
}
async function adapter(baseSystem?: string, configuredReadRules: any[] = [], subagentInput: unknown = nativeInput) {
  let saved: Preferences | null = structuredClone(preferences)
  let readFailure: unknown
  const store = {
    async read() {
      if (readFailure !== undefined) throw readFailure
      return structuredClone(saved)
    },
    async write(value: unknown) { saved = validatePreferences(value); return saved },
  }
  const definitions = new Map<string, any>(["plan", "build"].map(id => [
    id, { ...Agent.Info.default(Agent.ID.make(id)), system: baseSystem },
  ]))
  const tools = new Map<string, any>([["subagent", { name: "subagent", id: "subagent", input: subagentInput }]])
  const hooks = new Map<string, (event: any) => Promise<void>>()
  const toolHooks = new Map<string, (event: any) => Promise<void>>()
  const sessions = new Map<string, any>()
  const messages = new Map<string, any[]>()
  const storage = new Map<string, any>()
  const requests: any[] = []
  const launches: any[] = []
  const permissionChecks: any[] = []
  const nativeDispatches: any[] = []
  const rpcEvents: any[] = []
  let nativeReports = 0
  let waits = 0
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
      async list() { return [...tools.values()] },
      async hook(name: string, callback: any) { toolHooks.set(name, callback); return registration },
      async transform(callback: any) { callback({ add(tool: any) { tools.set(tool.name, tool) } }); return registration },
    },
    rpc: {
      async register(contract: any, methods: any) {
        const failure = Symbol("declared RPC failure")
        rpc = Object.fromEntries(Object.entries(methods).map(([name, handler]) => [name, async (input: unknown) => {
          const result = await (handler as any)(input, {
            signal: new AbortController().signal,
            error(type: string, message: string, data: unknown) {
              // Enforce the declared contract instead of accepting any error name/data.
              assert.deepEqual(contract.methods[name].errors?.[type], { type: "object", additionalProperties: false })
              assert.equal(typeof message, "string")
              assert.deepEqual(data, {})
              return { [failure]: true, type, message, data }
            },
          })
          if (result?.[failure]) throw { type: result.type, message: result.message, data: result.data }
          return result
        }]))
        return { ...registration, events: { async emit(name: string, data: any) { rpcEvents.push({ name, data }) } } }
      },
    },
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
      async wait() { waits++ },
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
      tools: Object.fromEntries(["read", "glob", "grep", "shell", "subagent", "codemode", "cpd_plan_ready"].map(id => [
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
  async function before(input: any, sessionID: string, codemode = false) {
    const event = {
      tool: "subagent", info: tools.get("subagent"), input: structuredClone(input), sessionID,
      agent: sessions.get(sessionID).agent, codemode, id: "call", messageID: "message",
    }
    await toolHooks.get("execute.before")!(event)
    return event
  }
  // Mock the native executor boundary. Permission enforcement/inheritance/reporting are
  // upstream responsibilities, not duplicated by the plugin's routing hook.
  async function dispatch(input: any, sessionID: string, codemode = false) {
    const event = await before(input, sessionID, codemode)
    nativeDispatches.push(structuredClone({ input: event.input, codemode }))
    await context.permission.assert({ sessionID, agent: event.agent, action: "subagent", resources: [event.input.agent] })
    const root = sessions.get(sessionID)
    const child = event.input.sessionID ? sessions.get(event.input.sessionID) : await context.session.create({
      parentID: sessionID, agent: event.input.agent, model: Model.Ref.parse(event.input.model),
      permissions: structuredClone(root.permissions ?? []),
    })
    await context.session.prompt({ sessionID: child.id, text: event.input.prompt })
    nativeReports++
    return { content: "Native background result", sessionID: child.id }
  }
  let cleanup = await setupPlanBuild(context as unknown as Plugin.Context, store)
  return {
    definitions, tools, hooks, toolHooks, sessions, messages, storage, requests, launches, permissionChecks, request, permissionDecision,
    nativeDispatches, rpcEvents, before, dispatch,
    get nativeReports() { return nativeReports },
    get waits() { return waits },
    get rpc() { return rpc },
    async cleanup() { await cleanup() },
    async reload() { await cleanup(); cleanup = await setupPlanBuild(context as unknown as Plugin.Context, store) },
    createNative() { return context.session.create({ agent: "build", model: preferences.defaults.build }) },
    failModel(id: string) { failModelID = id },
    sendPrompt(sessionID: string) { return context.session.prompt({ sessionID, text: "Manual request" }) },
    get subscribedTypes() { return subscribedTypes },
    addInventory(id: string, providerID = "p") { inventory.push({ providerID, id, name: id, enabled: true, variants: [{ id: "high" }] }) },
    removeInventory(id: string) { inventory = inventory.filter(model => model.id !== id) },
    corruptPreferences() { saved = { version: 9 } as unknown as Preferences },
    clearPreferences() { saved = null },
    failPreferencesRead(error: unknown) { readFailure = error },
    async emit(type: string, sessionID: string) {
      await new Promise<void>(resolve => {
        consumed = resolve
        waiting!({ done: false, value: { type, location: { directory: "/project" }, data: { sessionID } } })
      })
    },
    async launch(role: "quick" | "deep", sessionID: string, codemode = false) {
      return dispatch({ agent: agents[role], description: "Research", prompt: "Investigate this question" }, sessionID, codemode)
    },
  }
}

test("machine choices are independent and legacy path rules never override them", async () => {
  const work = await adapter()
  const personal = await adapter()
  try {
    const selected = (providerID: string): Preferences => ({
      version: 1,
      defaults: Object.fromEntries(["plan", "build", "quick", "deep"].map(role =>
        [role, { providerID, id: `${providerID}-${role}` }])) as Preferences["defaults"],
      rules: [],
    })
    const workChoices = selected("bifrost")
    workChoices.rules = [{
      id: "legacy", kind: "repo", path: "/canonical",
      models: { plan: { providerID: "unavailable-personal-provider", id: "must-not-be-used" } },
    }]
    const personalChoices = selected("openai")
    for (const ref of Object.values(workChoices.defaults)) work.addInventory(ref.id, ref.providerID)
    for (const ref of Object.values(personalChoices.defaults)) personal.addInventory(ref.id, ref.providerID)
    await work.rpc.saveSettings({ preferences: workChoices })
    await personal.rpc.saveSettings({ preferences: personalChoices })
    await work.rpc.newPlan({})
    await personal.rpc.newPlan({})
    assert.deepEqual(work.launches[0].model, workChoices.defaults.plan)
    assert.deepEqual(personal.launches[0].model, personalChoices.defaults.plan)
    assert.deepEqual((await work.rpc.getSettings({})).preferences, workChoices)
    assert.deepEqual((await personal.rpc.getSettings({})).preferences, personalChoices)
    personal.removeInventory(personalChoices.defaults.plan.id)
    await assert.rejects(personal.rpc.newPlan({}), { type: "action_failed", message: /Unavailable model/ })
    assert.equal(personal.launches.length, 1)
  } finally {
    await work.cleanup()
    await personal.cleanup()
  }
})

test("every RPC method declares an empty-data actionable error", () => {
  for (const method of Object.values(PlanBuild.methods)) {
    assert.deepEqual(method.errors, { action_failed: { type: "object", additionalProperties: false } })
  }
})

test("actionable errors survive HTTP and the real Promise RPC client without side effects", async () => {
  const f = await adapter()
  // Only the transport is simulated: no live OpenCode server, models or preferences.
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const { input } = JSON.parse(Buffer.concat(chunks).toString())
      const method = new URL(request.url!, "http://localhost").pathname.split("/").at(-1)!
      const output = await f.rpc[method](input)
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ output }))
    } catch (error) {
      // Core's declared-error wire format; the adapter checks context.error's schema.
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ _tag: "RpcError", ...error as object }))
    }
  })
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const address = server.address() as { port: number }
    const rpc = OpenCode.make({ baseUrl: `http://127.0.0.1:${address.port}` }).rpc(PlanBuild)
    const native = await f.createNative()
    f.messages.set(native.id, [{ type: "user", text: "Existing task" }])
    const sessions = structuredClone([...f.sessions])
    const messages = structuredClone([...f.messages])
    const settings = await f.rpc.getSettings({})
    await assert.rejects(rpc.saveSettings({ preferences: { version: 9 } }), {
      type: "action_failed", message: "preferences.version must be 1", data: {},
    })
    assert.deepEqual(await f.rpc.getSettings({}), settings)
    assert.deepEqual(f.rpcEvents, [])
    await assert.rejects(rpc.startPlan({ sessionID: native.id }), {
      type: "action_failed", message: "Start Plan requires an empty, idle, top-level conversation.", data: {},
    })
    assert.deepEqual([...f.messages], messages)
    f.messages.set(native.id, [])
    f.clearPreferences()
    await assert.rejects(rpc.startPlan({ sessionID: native.id }), {
      type: "action_failed", message: "Configure Plan & Build models first.", data: {},
    })
    await assert.rejects(rpc.newPlan({}), {
      type: "action_failed", message: "Configure Plan & Build models first.", data: {},
    })
    assert.deepEqual([...f.sessions], sessions)
    assert.deepEqual([...f.messages], [[native.id, []]])
    assert.equal(f.launches.length, 1) // Only the test's occupied native conversation.
    assert.deepEqual([...f.storage], [])
    assert.deepEqual(f.requests, [])
    assert.equal((await rpc.getState({ sessionID: native.id }) as any).phase, "unmanaged")
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await f.cleanup()
  }
})

test("all session RPCs preserve actionable location validation failures", async () => {
  const f = await adapter()
  try {
    const native = await f.createNative()
    f.sessions.get(native.id).location.directory = "/another-project"
    const sessions = structuredClone([...f.sessions])
    for (const method of ["getState", "startPlan", "implement", "backToPlan"]) {
      await assert.rejects(f.rpc[method]({ sessionID: native.id }), {
        type: "action_failed", message: "Open Plan & Build in the conversation's own project location.", data: {},
      })
    }
    assert.deepEqual([...f.sessions], sessions)
    assert.deepEqual([...f.storage], [])
    assert.deepEqual(f.requests, [])
  } finally { await f.cleanup() }
})

test("RPC failures never stringify structured errors or quote malformed settings JSON", async () => {
  const f = await adapter()
  try {
    f.failPreferencesRead({ message: "credential-secret", response: { body: "credential-secret" } })
    await assert.rejects(f.rpc.getSettings({}), {
      type: "action_failed", message: "Plan & Build could not complete this action. Check the server log and retry.", data: {},
    })
    f.failPreferencesRead(new SyntaxError('Unexpected token in "credential-secret"'))
    await assert.rejects(f.rpc.getSettings({}), {
      type: "action_failed", message: "Plan & Build preferences contain invalid JSON. Correct the preferences file and retry.", data: {},
    })
    assert.deepEqual(f.requests, [])
    assert.deepEqual([...f.storage], [])
    assert.deepEqual(f.rpcEvents, [])
  } finally { await f.cleanup() }
})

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
    assert.equal(f.definitions.get(agents.quick).hidden, false)
    assert.equal(f.definitions.get(agents.deep).mode, "subagent")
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
    assert.equal((await f.launch("quick", sessionID)).content, "Native background result")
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
    await assert.rejects(f.launch("deep", childID), /Read-only helpers/)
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
    await assert.rejects(f.rpc.startPlan({ sessionID: nonempty.id }), {
      type: "action_failed", message: "Start Plan requires an empty, idle, top-level conversation.", data: {},
    })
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
    assert.equal(state.recoveryRequired, true)
    assert.equal(f.sessions.get(native.id).agent, "build")
    assert.deepEqual(f.sessions.get(native.id).model, preferences.defaults.build)
    await assert.rejects(f.sendPrompt(native.id), /blocked/)
    await f.reload()
    const recovered = await f.rpc.getState({ sessionID: native.id })
    assert.equal(recovered.recoveryRequired, true)
    assert.equal(recovered.error, state.error)
    assert.match(recovered.error, /Back to Plan/)
    await assert.rejects(f.sendPrompt(native.id), /blocked/)
    assert.equal(f.requests.length, 0)
    f.failModel("unavailable-model")
    const restored = await f.rpc.backToPlan({ sessionID: native.id })
    assert.equal(restored.recoveryRequired, false)
    assert.equal(restored.error, undefined)
    await f.sendPrompt(native.id)
    assert.equal(f.requests.length, 1)
  } finally { await f.cleanup() }
})

const effectNativeInput = Schema.Struct({
  agent: Agent.ID, description: Schema.String, prompt: Schema.String,
  model: Schema.optionalKey(Schema.String), sessionID: Schema.optionalKey(Schema.String),
})
const standardNativeInput = {
  "~standard": {
    version: 1, vendor: "test",
    validate(input: any) {
      if (!input || ["agent", "description", "prompt"].some(key => typeof input[key] !== "string") ||
          ["model", "sessionID"].some(key => input[key] !== undefined && typeof input[key] !== "string")) {
        return { issues: [{ message: "Expected native subagent string fields" }] }
      }
      return { value: input }
    },
  },
}
for (const [name, input] of [["JSON Schema", nativeInput], ["Effect codec", effectNativeInput], ["Standard Schema", standardNativeInput]] as const) {
  test(`native compatibility accepts documented ${name} input`, async () => {
    const f = await adapter(undefined, [], input)
    try {
      const { sessionID } = await f.rpc.newPlan({})
      await f.launch("quick", sessionID)
      assert.equal(f.nativeDispatches[0].input.model, "p/quick")
    } finally { await f.cleanup() }
  })
}
test("genuinely incompatible native schemas fail closed", async () => {
  await assert.rejects(assertNativeSubagentSchema({ ...nativeInput, properties: { ...nativeInput.properties, model: { type: "object" } } }), /requires.*native subagent schema/)
  await assert.rejects(assertNativeSubagentSchema({
    "~standard": { validate(input: any) { const { model, ...value } = input; return { value } } },
  }), /requires.*native subagent schema/)
  await assert.rejects(assertNativeSubagentSchema({
    "~standard": { validate(input: any) { return { value: input } } },
  }), /requires.*native subagent schema/)
  await assert.rejects(adapter(undefined, [], {}), /requires.*native subagent schema/)
})
test("unsupported refreshed Code Mode schema blocks helper dispatch", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    f.tools.get("subagent").options = {
      codemode: { input: { ...nativeInput, properties: { ...nativeInput.properties, model: { type: "object" } } } },
    }
    await assert.rejects(f.launch("quick", sessionID, true), /requires.*native subagent schema/)
    assert.equal(f.nativeDispatches.length, 0)
  } finally { await f.cleanup() }
})
for (const codemode of [false, true]) test(`native ${codemode ? "Code Mode" : "direct"} dispatch injects cross-provider model and retains upstream reporting`, async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    const changed = structuredClone(preferences)
    changed.defaults.quick = { providerID: "remote", id: "researcher", variant: "high" }
    f.addInventory("researcher", "remote")
    await f.rpc.saveSettings({ preferences: changed })
    const result = await f.dispatch({
      agent: agents.quick, description: "Investigate", prompt: "Question", model: "wrong/provider",
    }, sessionID, codemode)
    assert.equal(f.nativeDispatches[0].input.model, "remote/researcher#high")
    assert.equal(f.nativeDispatches[0].codemode, codemode)
    assert.deepEqual(f.sessions.get(result.sessionID).model, changed.defaults.quick)
    assert.deepEqual(f.sessions.get(sessionID).model, preferences.defaults.plan)
    assert.equal(f.sessions.get(result.sessionID).metadata, undefined)
    assert.equal(f.nativeReports, 1)
    assert.equal(f.waits, 0)
    assert.equal(f.tools.has("cpd_quick"), false)
    assert.equal(f.tools.has("cpd_deep"), false)
  } finally { await f.cleanup() }
})
test("native follow-up pins stored child model and rejects cross-parent or cross-agent continuation", async () => {
  const f = await adapter()
  try {
    const first = await f.rpc.newPlan({})
    const child = await f.launch("quick", first.sessionID)
    const changed = structuredClone(preferences)
    changed.defaults.quick = { providerID: "remote", id: "new-quick" }
    f.addInventory("new-quick", "remote")
    await f.rpc.saveSettings({ preferences: changed })
    const second = await f.rpc.newPlan({})
    const input = {
      agent: agents.quick, description: "Follow up", prompt: "Question", sessionID: child.sessionID,
      model: "remote/new-quick",
    }
    const routed = await f.before(input, first.sessionID, true)
    assert.equal(routed.input.model, "p/quick")
    await assert.rejects(f.before(input, second.sessionID), /belong to this primary/)
    await assert.rejects(f.before({ ...input, agent: agents.deep }, first.sessionID), /same agent/)
    const count = f.launches.length
    await f.dispatch(input, first.sessionID)
    assert.equal(f.launches.length, count)
    assert.equal(f.nativeReports, 2)
    assert.equal(f.waits, 0)
    delete f.sessions.get(child.sessionID).model
    await assert.rejects(f.before(input, first.sessionID), /stored model/)
  } finally { await f.cleanup() }
})
test("unavailable helper model blocks before the native executor, permissions or child creation", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    f.removeInventory("deep")
    await assert.rejects(f.launch("deep", sessionID, true), /Unavailable/)
    assert.equal(f.nativeDispatches.length, 0)
    assert.equal(f.permissionChecks.length, 0)
    assert.equal(f.launches.length, 1)
    assert.equal(f.requests.length, 0)
  } finally { await f.cleanup() }
})
test("native ask rules remain at the executor boundary, not bypassed or checked twice by routing", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    f.sessions.get(sessionID).permissions = [{ action: "subagent", resource: agents.quick, effect: "ask" }]
    await assert.rejects(f.launch("quick", sessionID), /Permission approval required/)
    assert.equal(f.nativeDispatches.length, 1)
    assert.equal(f.permissionChecks.length, 1)
    assert.equal(f.launches.length, 1)
    assert.equal(f.nativeReports, 0)
  } finally { await f.cleanup() }
})
test("non-CPD native subagent calls are untouched and helper context is fail-closed", async () => {
  const f = await adapter()
  try {
    const native = await f.createNative()
    const input = { agent: "explore", description: "Original", prompt: "Original", model: "original/model" }
    assert.deepEqual((await f.before(input, native.id, true)).input, input)
    f.sessions.get(native.id).agent = agents.quick
    await assert.rejects(f.hooks.get("context")!(f.request(native.id)), /native child session/)
  } finally { await f.cleanup() }
})
test("helper execution guard enforces read-only/no-recursion even when session permissions allow everything", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    f.sessions.get(sessionID).permissions = [{ action: "*", resource: "*", effect: "allow" }]
    const child = await f.launch("quick", sessionID)
    for (const tool of ["shell", "write", "patch", "edit", "execute", "subagent"]) {
      await assert.rejects(f.toolHooks.get("execute.before")!({
        tool, agent: agents.quick, sessionID: child.sessionID, codemode: true, input: { agent: "general" },
      }), /Read-only helpers/)
    }
    await f.toolHooks.get("execute.before")!({ tool: "read", agent: agents.quick, sessionID: child.sessionID, input: { path: "src/index.ts" } })
  } finally { await f.cleanup() }
})
test("settingsChanged refreshes ready preview while building preview stays pinned to the actual model", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    const session = f.sessions.get(sessionID)
    session.time.busy = 10
    const request = f.request(sessionID)
    await f.hooks.get("context")!(request)
    const revision = (request.tools.cpd_plan_ready.input as any).properties.revision.const
    await f.tools.get("cpd_plan_ready").execute({ revision }, { sessionID, agent: agents.plan })
    session.time.idle = 20; session.outcome = "succeeded"
    await f.emit("session.execution.succeeded", sessionID)
    const changed = structuredClone(preferences)
    changed.defaults.build = { providerID: "remote", id: "builder", variant: "high" }
    f.addInventory("builder", "remote")
    await f.rpc.saveSettings({ preferences: changed })
    assert.deepEqual(f.rpcEvents, [{ name: "settingsChanged", data: {} }])
    assert.deepEqual((await f.rpc.getState({ sessionID })).implementationModel, changed.defaults.build)
    assert.deepEqual(session.model, preferences.defaults.plan)
    const building = await f.rpc.implement({ sessionID })
    assert.deepEqual(building.implementationModel, changed.defaults.build)
    changed.defaults.build = { providerID: "p", id: "build" }
    await f.rpc.saveSettings({ preferences: changed })
    assert.deepEqual((await f.rpc.getState({ sessionID })).implementationModel, { providerID: "remote", id: "builder", variant: "high" })
    f.corruptPreferences()
    assert.deepEqual((await f.rpc.getState({ sessionID })).implementationModel, session.model)
    const stopped = await f.rpc.backToPlan({ sessionID })
    assert.ok(stopped.error)
  } finally { await f.cleanup() }
})
test("bad planning preview settings do not hide state or silently select a fallback", async () => {
  const f = await adapter()
  try {
    const { sessionID } = await f.rpc.newPlan({})
    const original = structuredClone(f.sessions.get(sessionID).model)
    f.corruptPreferences()
    const state = await f.rpc.getState({ sessionID })
    assert.equal(state.phase, "planning")
    assert.equal(state.implementationModel, null)
    assert.ok(state.error)
    assert.deepEqual(f.sessions.get(sessionID).model, original)
    const result = await f.rpc.backToPlan({ sessionID })
    assert.ok(result.error)
    assert.deepEqual(f.sessions.get(sessionID).model, original)
    assert.equal(f.rpcEvents.length, 0)
  } finally { await f.cleanup() }
})
