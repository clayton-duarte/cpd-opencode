import { Plugin } from "@opencode/plugin"
import type { Model } from "@opencode/plugin"
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { validatePreferences, resolveProfile, validateResolvedModels, type ModelRef, type Preferences, type Profile } from "./profiles.ts"
import { PlanBuild, type Settings } from "./rpc.ts"
import { agents, createWorkflow } from "./workflow.ts"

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

export default Plugin.define({
  id: "cpd-plan-build",
  async setup(ctx) {
    const store = createPreferencesStore()
    let profile: Profile | undefined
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
          if (base) {
            agent.permissions = structuredClone(base.permissions)
            agent.system = base.system
          }
          agent.mode = primary ? "primary" : "subagent"
          agent.description = primary ? `Project ${role} workflow` : `Generic read-only ${role} research helper`
          agent.model = profile?.[role] as Model.Ref | undefined
          if (!primary) {
            agent.system = "Research the delegated question and report findings. Do not edit files, execute shell commands, or delegate to another agent."
            agent.permissions = [
              { action: "*", resource: "*", effect: "deny" },
              ...["read", "glob", "grep"].map(action => ({ action, resource: "*", effect: "allow" as const })),
            ]
          } else {
            agent.system = (agent.system ?? "") + "\nUse cpd-quick or cpd-deep for generic read-only investigation when useful."
            if (role === "plan") agent.system += "\nWhen the plan is complete and actionable, call cpd_plan_ready. A new user prompt invalidates readiness."
          }
        })
      }
    }))
    const prepare = async (directory: string) => {
      const next = await getProfile(directory)
      validateResolvedModels(next, await models())
      profile = next
      await ctx.agent.reload()
      return next
    }
    const workflow = createWorkflow({
      async inspect(sessionID) {
        const session = await localSession(sessionID)
        return {
          id: session.id, parentID: session.parentID, agent: session.agent,
          busy: !!session.time.busy && (!session.time.idle || session.time.busy > session.time.idle),
          canonicalDirectory: ctx.location.project.canonical,
        }
      },
      async empty(sessionID) { return (await ctx.session.context({ sessionID })).length === 0 },
      profile: prepare, validate,
      async create(model) {
        const session = await ctx.session.create({ agent: agents.plan, model: model as Model.Ref, location: ctx.location })
        return session.id
      },
      async switchAgent(sessionID, agent) { await ctx.session.switchAgent({ sessionID, agent }) },
      async switchModel(sessionID, model) { await ctx.session.switchModel({ sessionID, model: model as Model.Ref }) },
      async prompt(sessionID, text) { await ctx.session.prompt({ sessionID, text }) },
      async interrupt(sessionID) {
        await ctx.session.interrupt({ sessionID, resume: false })
        await ctx.session.wait({ sessionID })
      },
    })
    registrations.push(await ctx.session.hook("prompt", event => { workflow.invalidate(event.sessionID) }))
    registrations.push(await ctx.session.hook("context", async event => {
      const helper = event.agent === agents.quick || event.agent === agents.deep
      if (helper) {
        await localSession(event.sessionID)
        if (!profile) throw new Error("Helpers require an explicitly started Plan & Build conversation.")
        const role = event.agent === agents.quick ? "quick" : "deep"
        await validate(profile[role])
        if (event.model.providerID !== profile[role].providerID || event.model.id !== profile[role].id ||
            event.model.variant !== profile[role].variant) throw new Error("Helper model differs from the project profile; request blocked.")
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
          return { content: "Plan ready. The user can now choose Implement." }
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
    return async () => { for (const registration of registrations.reverse()) await registration.dispose() }
  },
})
