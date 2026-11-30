import { Plugin, Model } from "@opencode/plugin"
import type { Rpc } from "@opencode/plugin/rpc"
import { Schema } from "effect"
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { validatePreferences, type ModelRef, type Preferences } from "./profiles.ts"
import { PlanBuild, type Settings } from "./rpc.ts"
import { agents, createWorkflow, type WorkflowRecord } from "./workflow.ts"

// Deliberately not ctx.storage: the SDK only promises plugin scope, not cross-location scope.
export function createPreferencesStore(file = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cpd-plan-build", "preferences.json")) {
  return {
    async read(): Promise<Preferences | null> {
      try { return validatePreferences(JSON.parse(await readFile(file, "utf8"))) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
        throw error
      }
    },
    async write(input: unknown): Promise<Preferences> {
      const preferences = validatePreferences(input)
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(preferences, null, 2) + "\n", { mode: 0o600, flag: "wx" })
        await rename(temporary, file)
      } finally { await unlink(temporary).catch(() => {}) }
      return preferences
    },
  }
}

export async function assertNativeSubagentSchema(input: unknown) {
  const incompatible = () => new Error("Plan & Build requires the SDK 2.4 native subagent schema: agent/description/prompt strings and optional model/sessionID strings. Helpers are unavailable; no fallback was selected.")
  let schema: any
  const standard = (input as any)?.["~standard"]
  if (!Schema.isSchema(input) && typeof standard?.validate === "function") {
    const sample = {
      agent: agents.quick, description: "Schema compatibility check", prompt: "Schema compatibility check",
      model: "opencode/compatibility-check#variant", sessionID: "ses_00000000000000000000000000",
    }
    try {
      const result = await standard.validate(sample)
      if (result.issues || !result.value || Object.entries(sample).some(([key, value]) => result.value[key] !== value)) throw incompatible()
      const invalid = await standard.validate({ ...sample, model: {} })
      if (!invalid.issues?.length) throw incompatible()
      return
    } catch { throw incompatible() }
  }
  try {
    schema = Schema.isSchema(input)
      ? Schema.toJsonSchemaDocument(input, { referencePolicy: () => undefined }).schema
      : input
  } catch { throw incompatible() }
  if (!schema || schema.type !== "object" || !Array.isArray(schema.required)) throw incompatible()
  for (const key of ["agent", "description", "prompt"]) {
    if (!schema.required.includes(key) || schema.properties?.[key]?.type !== "string") throw incompatible()
  }
  if (schema.required.some((key: string) => !["agent", "description", "prompt"].includes(key))) throw incompatible()
  for (const key of ["model", "sessionID"]) {
    const field = schema.properties?.[key]
    // Effect's JSON codec represents optional strings as string | null.
    if (field?.type !== "string" && !(Array.isArray(field?.anyOf) &&
        field.anyOf.some((item: any) => item.type === "string") &&
        field.anyOf.every((item: any) => item.type === "string" || item.type === "null"))) throw incompatible()
  }
}
function nativeModel(ref: ModelRef) {
  const value = `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`
  const parsed = Model.Ref.parse(value)
  if (parsed.providerID !== ref.providerID || parsed.id !== ref.id || parsed.variant !== ref.variant) {
    throw new Error("The selected model cannot be represented by the native subagent model reference. No fallback was selected.")
  }
  return value
}

export async function setupPlanBuild(ctx: Plugin.Context, store = createPreferencesStore()) {
    const models = async () => (await ctx.model.list({ location: ctx.location, types: ["chat"] })).data.filter(model => model.enabled).map(model => ({
      providerID: model.providerID, id: model.id, name: model.name,
      variants: model.variants.map(variant => variant.id),
    }))
    const settings = async (): Promise<Settings> => ({ preferences: await store.read(), models: await models() })
    const validate = async (ref: ModelRef) => {
      const model = (await models()).find(item => item.providerID === ref.providerID && item.id === ref.id)
      if (!model || (ref.variant && !model.variants.includes(ref.variant))) {
        throw new Error(`Unavailable model or variant: ${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}. No fallback was selected.`)
      }
    }
    const getProfile = async (_directory: string) => {
      const preferences = await store.read()
      if (!preferences) throw new Error("Configure Plan & Build models first.")
      // Model choices belong to this server/machine, regardless of repository path.
      // Version-1 rules remain stored for compatibility, but no longer route requests.
      return preferences.defaults
    }
    const localSession = async (sessionID: string) => {
      const session = await ctx.session.get({ sessionID })
      // Plugin.Context 2.4.0 has no location.get. Never substitute this instance's project for another location.
      if (session.location.directory !== ctx.location.directory) {
        throw new Error("Open Plan & Build in the conversation's own project location.")
      }
      return session
    }
    const registrations: Array<{ dispose(): Promise<void> }> = []
    registrations.push(await ctx.agent.transform(editor => {
      for (const role of ["plan", "build", "quick", "deep"] as const) {
        const primary = role === "plan" || role === "build"
        const base = editor.get(role === "build" ? "build" : "plan")
        editor.update(agents[role], agent => {
          if (primary && base) {
            agent.permissions = structuredClone(base.permissions)
            agent.system = base.system
            agent.request = structuredClone(base.request)
            agent.steps = base.steps
            agent.color = base.color
          }
          agent.mode = primary ? "primary" : "subagent"
          agent.description = primary ? `Project ${role} workflow` : role === "quick"
            ? "Bounded, targeted read-only lookup of a specific fact, symbol, or small set of files"
            : "Complex read-only investigation, synthesis across sources, or detailed review"
          // Native child creation supplies an explicit model; never cache a location-wide helper model.
          if (!primary) { delete agent.model; agent.hidden = false }
          if (!primary) {
            agent.system = "Research the delegated question and report findings. Do not edit files, execute shell commands, or delegate to another agent."
            // Keep Core defaults and configured read restrictions (including .env asks).
            // No blanket read grants: they would override earlier configured deny/ask rules.
            agent.permissions.push(...["edit", "shell", "subagent", "execute"].map(action => ({
              action, resource: "*", effect: "deny" as const,
            })))
          }
        })
      }
    }))
    const nativeSubagent = (await ctx.tool.list()).find(tool => tool.id === "subagent")
    if (!nativeSubagent) throw new Error("Plan & Build requires the native subagent tool; helpers cannot be routed on this server.")
    const checkSubagent = async (tool: typeof nativeSubagent) => {
      await assertNativeSubagentSchema(tool.input)
      if (typeof tool.options?.codemode === "object" && tool.options.codemode.input) {
        await assertNativeSubagentSchema(tool.options.codemode.input)
      }
    }
    await checkSubagent(nativeSubagent)
    const workflow = createWorkflow({
      async inspect(sessionID) {
        const session = await localSession(sessionID)
        return {
          id: session.id, parentID: session.parentID, agent: session.agent, model: session.model,
          busy: !!session.time.busy && (!session.time.idle || session.time.busy > session.time.idle),
          execution: session.time.busy, outcome: session.outcome,
          canonicalDirectory: ctx.location.project.canonical,
        }
      },
      async empty(sessionID) {
        return (await ctx.session.context({ sessionID })).every(message =>
          ["agent-switched", "model-switched", "location-switched"].includes(message.type))
      },
      profile: getProfile, validate,
      async create(model) {
        const session = await ctx.session.create({ agent: agents.plan, model: model as Model.Ref, location: ctx.location })
        return session.id
      },
      async switchAgent(sessionID, agent) { await ctx.session.switchAgent({ sessionID, agent }) },
      async switchModel(sessionID, model) { await ctx.session.switchModel({ sessionID, model: model as Model.Ref }) },
      async prompt(sessionID, text, admissionID) {
        await ctx.session.prompt({ sessionID, text, metadata: { cpdPlanBuildAdmission: admissionID } })
      },
      async interrupt(sessionID) {
        await ctx.session.interrupt({ sessionID, resume: false })
        await ctx.session.wait({ sessionID })
      },
      async load(sessionID) {
        // Validate location before reading any persisted record for this session.
        await localSession(sessionID)
        const value = await ctx.storage.get(`workflow/${sessionID}`)
        if (value === undefined) return undefined
        const record = value as unknown as WorkflowRecord
        if (!record || !["planning", "ready", "building"].includes(record.phase) ||
            !Number.isSafeInteger(record.revision) || record.revision < 0) throw new Error("Invalid stored workflow state.")
        const profile = validatePreferences({ version: 1, defaults: record.profile, rules: [] }).defaults
        return {
          phase: record.phase, profile, revision: record.revision,
          ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
          ...(record.blocked === true ? { blocked: true } : {}),
          ...(record.selection === "selecting" || record.selection === "admitting" ? { selection: record.selection } : {}),
        }
      },
      async save(sessionID, record) {
        await ctx.storage.set(`workflow/${sessionID}`, JSON.parse(JSON.stringify(record)))
      },
    })
    registrations.push(await ctx.session.hook("prompt", async event => {
      if ((await ctx.session.get({ sessionID: event.sessionID })).location.directory !== ctx.location.directory) return
      await workflow.admit(event.sessionID, typeof event.metadata?.cpdPlanBuildAdmission === "string" ? event.metadata.cpdPlanBuildAdmission : undefined)
    }))
    registrations.push(await ctx.session.hook("context", async event => {
      const helper = event.agent === agents.quick || event.agent === agents.deep
      const primary = event.agent === agents.plan || event.agent === agents.build
      if (primary) {
        await workflow.assertRunnable(event.sessionID)
        const state = await workflow.state(event.sessionID)
        if (state.phase !== "unmanaged") {
          event.system.push({
            type: "text",
            text: "Use the native subagent tool with agent cpd-quick for bounded targeted lookups or cpd-deep for complex investigation, synthesis, and review. Both are generic read-only helpers; native subagent background execution and reporting apply." +
              (event.agent === agents.plan ? "\nWhen the plan is actionable, call cpd_plan_ready with the revision in its schema. Readiness is provisional until this execution finishes successfully." : ""),
          })
        }
      }
      if (helper) {
        const session = await localSession(event.sessionID)
        if (!session.parentID || session.agent !== event.agent || !session.model) {
          throw new Error("Helpers require a native child session with an explicit stored agent and model.")
        }
        const root = await localSession(session.parentID)
        if (root.parentID || (await workflow.state(root.id)).phase === "unmanaged") throw new Error("Helper parent is not a managed primary conversation.")
        await validate(session.model)
        if (event.model.providerID !== session.model.providerID || event.model.id !== session.model.id ||
            event.model.variant !== session.model.variant) throw new Error("Helper model differs from its stored launch selection; request blocked.")
        // Tool snapshot restriction also blocks shell, Code Mode and recursive delegation.
        for (const tool of Object.keys(event.tools)) if (!["read", "glob", "grep"].includes(tool)) delete event.tools[tool]
      }
      const revision = workflow.revision(event.sessionID)
      if (event.agent !== agents.plan || helper || revision === undefined) delete event.tools.cpd_plan_ready
      else if (event.tools.cpd_plan_ready) {
        event.tools.cpd_plan_ready.input = {
          type: "object", properties: { revision: { type: "integer", const: revision } },
          required: ["revision"], additionalProperties: false,
        }
      }
    }))
    registrations.push(await ctx.tool.hook("execute.before", async event => {
      if (event.agent === agents.quick || event.agent === agents.deep) {
        if (!["read", "glob", "grep"].includes(event.tool)) throw new Error("Read-only helpers cannot mutate files, execute commands, or delegate.")
        return
      }
      if (event.tool !== "subagent" || !event.input || typeof event.input !== "object") return
      const input = event.input as { agent?: string; model?: string; sessionID?: string }
      if (input.agent !== agents.quick && input.agent !== agents.deep) return
      if (!event.info) throw new Error("Native subagent tool schema is unavailable; helper dispatch was blocked.")
      await checkSubagent({ ...event.info, id: "subagent" })
      const root = await localSession(event.sessionID)
      if (root.parentID || root.agent !== event.agent || ![agents.plan, agents.build].includes(event.agent as typeof agents.plan) ||
          (await workflow.state(root.id)).phase === "unmanaged") throw new Error("Only a managed primary can launch helpers.")
      await workflow.assertRunnable(root.id)
      let model: ModelRef
      if (input.sessionID !== undefined) {
        if (typeof input.sessionID !== "string" || !input.sessionID) throw new Error("Invalid native helper follow-up session ID.")
        const child = await localSession(input.sessionID)
        if (child.parentID !== root.id || child.agent !== input.agent || !child.model) {
          throw new Error("Helper follow-up must belong to this primary and retain the same agent and stored model.")
        }
        model = child.model
      } else {
        const profile = await getProfile(ctx.location.project.canonical)
        model = profile[input.agent === agents.quick ? "quick" : "deep"]
      }
      await validate(model)
      input.model = nativeModel(model)
      // Do not execute or report the child ourselves. Core owns permissions, inheritance,
      // background execution and results for direct calls and Code Mode alike.
    }))
    registrations.push(await ctx.tool.transform(editor => {
      editor.add({
        name: "cpd_plan_ready",
        description: "Signal that the primary Plan has produced a complete, actionable implementation plan.",
        input: {
          type: "object", properties: { revision: { type: "integer" } },
          required: ["revision"], additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input, context) {
          await workflow.ready(context.sessionID, context.agent, (input as { revision: number }).revision)
          return { content: "Plan-ready signal recorded. Implement becomes available only after this planner execution succeeds." }
        },
      })
    }))
    const sessionID = (input: unknown) => (input as { sessionID: string }).sessionID
    const actionable = <T>(run: (input: unknown) => Promise<T>) =>
      async (input: unknown, context: { error: Rpc.ErrorFactory<typeof PlanBuild.methods.getSettings> }) => {
        try { return await run(input) }
        catch (error) {
          // SDK failures can be structured objects. Never stringify them, include a stack,
          // or forward SyntaxError messages (which can quote the settings file contents).
          const message = error instanceof Error && error.constructor === Error && error.message.trim()
            ? error.message
            : error instanceof SyntaxError ? "Plan & Build preferences contain invalid JSON. Correct the preferences file and retry."
            : "Plan & Build could not complete this action. Check the server log and retry."
          return context.error("action_failed", message, {})
        }
      }
    let emitSettingsChanged = async () => {}
    const rpcRegistration = await ctx.rpc.register(PlanBuild, {
      getSettings: actionable(() => settings()),
      saveSettings: actionable(async input => {
        await store.write((input as { preferences: unknown }).preferences)
        await emitSettingsChanged()
        return settings()
      }),
      getState: actionable(input => workflow.state(sessionID(input))),
      startPlan: actionable(input => workflow.startPlan(sessionID(input))),
      implement: actionable(input => workflow.implement(sessionID(input))),
      backToPlan: actionable(input => workflow.backToPlan(sessionID(input))),
      newPlan: actionable(() => workflow.newPlan(ctx.location.project.canonical)),
    })
    emitSettingsChanged = () => rpcRegistration.events.emit("settingsChanged", {})
    registrations.push(rpcRegistration)
    const controller = new AbortController()
    const events = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
          signal: controller.signal,
        })) {
          if (event.location?.directory !== ctx.location.directory) continue
          // state reconciles the exact captured execution/revision, not the stream's arrival order.
          try { await workflow.state(event.data.sessionID) }
          catch (error) { console.error("Plan & Build could not reconcile a session outcome", error) }
        }
      } catch (error) { if (!controller.signal.aborted) console.error("Plan & Build outcome subscription failed", error) }
    })()
    return async () => {
      controller.abort()
      await events
      for (const registration of registrations.reverse()) await registration.dispose()
    }
}

export default Plugin.define({ id: "cpd-plan-build", setup: setupPlanBuild })
