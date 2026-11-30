import { Plugin } from "@opencode/plugin"
import type { Model } from "@opencode/plugin"
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { validatePreferences, resolveProfile, type ModelRef, type Preferences } from "./profiles.ts"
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
    const getProfile = async (directory: string) => {
      const preferences = await store.read()
      if (!preferences) throw new Error("Configure Plan & Build models first.")
      return resolveProfile(preferences, directory)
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
            if (primary) {
              agent.request = structuredClone(base.request)
              agent.steps = base.steps
              agent.color = base.color
            }
          }
          agent.mode = primary ? "primary" : "subagent"
          agent.description = primary ? `Project ${role} workflow` : role === "quick"
            ? "Bounded, targeted read-only lookup of a specific fact, symbol, or small set of files"
            : "Complex read-only investigation, synthesis across sources, or detailed review"
          // Child creation supplies an explicit model; never cache a location-wide helper model.
          if (!primary) { delete agent.model; agent.hidden = true }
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
      let managedPrimary = false
      if (primary) {
        await workflow.assertRunnable(event.sessionID)
        const state = await workflow.state(event.sessionID)
        if (state.phase !== "unmanaged") {
          managedPrimary = true
          event.system.push({
            type: "text",
            text: "Use cpd_quick for bounded targeted lookups or cpd_deep for complex investigation, synthesis, and review. Both are generic read-only helpers." +
              (event.agent === agents.plan ? "\nWhen the plan is actionable, call cpd_plan_ready with the revision in its schema. Readiness is provisional until this execution finishes successfully." : ""),
          })
        }
      }
      if (!managedPrimary) {
        delete event.tools.cpd_quick
        delete event.tools.cpd_deep
      }
      if (helper) {
        const session = await localSession(event.sessionID)
        const role = event.agent === agents.quick ? "quick" : "deep"
        const provenance = session.metadata?.cpdPlanBuildHelper as { rootSessionID?: string; role?: string; model?: ModelRef } | undefined
        if (!provenance?.rootSessionID || provenance.role !== role || session.parentID !== provenance.rootSessionID || !provenance.model) {
          throw new Error("Launch helpers through cpd_quick or cpd_deep; direct delegation has no pinned model.")
        }
        const root = await localSession(provenance.rootSessionID)
        if (root.parentID || (await workflow.state(root.id)).phase === "unmanaged") throw new Error("Helper parent is not a managed primary conversation.")
        await validate(provenance.model)
        if (event.model.providerID !== provenance.model.providerID || event.model.id !== provenance.model.id ||
            event.model.variant !== provenance.model.variant) throw new Error("Helper model differs from its launch selection; request blocked.")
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
      for (const role of ["quick", "deep"] as const) editor.add({
        name: `cpd_${role}`,
        description: role === "quick" ? "Run a bounded targeted read-only lookup." : "Run complex read-only investigation, synthesis, or review.",
        input: {
          type: "object", properties: { prompt: { type: "string", minLength: 1 } },
          required: ["prompt"], additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input, context) {
          const root = await localSession(context.sessionID)
          if (root.parentID || ![agents.plan, agents.build].includes(context.agent as typeof agents.plan) ||
              (await workflow.state(root.id)).phase === "unmanaged") throw new Error("Only a managed primary can launch helpers.")
          await ctx.permission.assert({
             sessionID: root.id, agent: context.agent, action: "subagent", resources: [agents[role]], save: [agents[role]],
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })
          const profile = await getProfile(ctx.location.project.canonical)
          const model = profile[role]
          await validate(model)
          context.signal.throwIfAborted()
          // Session rules override agent rules. Read them again after approval/model validation,
          // and pass an independent launch-time snapshot instead of assuming create(parentID) inherits them.
          const launchRoot = await localSession(root.id)
          const child = await ctx.session.create({
            parentID: root.id, location: ctx.location, agent: agents[role], model: model as Model.Ref,
            permissions: structuredClone(launchRoot.permissions ?? []),
            metadata: { cpdPlanBuildHelper: { rootSessionID: root.id, role, model: { ...model } } },
          })
          const stop = () => { void ctx.session.interrupt({ sessionID: child.id, resume: false }).catch(console.error) }
          context.signal.addEventListener("abort", stop, { once: true })
          try {
            context.signal.throwIfAborted()
            await ctx.session.prompt({ sessionID: child.id, text: (input as { prompt: string }).prompt })
            await ctx.session.wait({ sessionID: child.id })
            const finished = await localSession(child.id)
            if (finished.outcome !== "succeeded") throw new Error(`Helper ${finished.outcome ?? "did not complete"}.`)
            const messages = await ctx.session.context({ sessionID: child.id })
            const content = messages.flatMap(message => message.type === "assistant"
              ? message.content.filter(part => part.type === "text").map(part => part.text) : []).join("\n\n")
            return { content: content || "Helper completed without a text result." }
          } catch (error) {
            try {
              await ctx.session.interrupt({ sessionID: child.id, resume: false })
              await ctx.session.wait({ sessionID: child.id })
            } catch (stopError) {
              throw new AggregateError([error, stopError], "Helper failed and could not be stopped.")
            }
            throw error
          } finally {
            if (context.signal.aborted) await ctx.session.interrupt({ sessionID: child.id, resume: false })
            context.signal.removeEventListener("abort", stop)
          }
        },
      })
    }))
    const sessionID = (input: unknown) => (input as { sessionID: string }).sessionID
    registrations.push(await ctx.rpc.register(PlanBuild, {
      getSettings: () => settings(),
      async saveSettings(input) {
        await store.write((input as { preferences: unknown }).preferences)
        return settings()
      },
      getState: input => workflow.state(sessionID(input)),
      startPlan: input => workflow.startPlan(sessionID(input)),
      implement: input => workflow.implement(sessionID(input)),
      backToPlan: input => workflow.backToPlan(sessionID(input)),
      newPlan: () => workflow.newPlan(ctx.location.project.canonical),
    }))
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
