import type { ModelRef, Profile } from "./profiles.ts"

export const agents = { plan: "cpd-plan", build: "cpd-build", quick: "cpd-quick", deep: "cpd-deep" } as const
export type Phase = "unmanaged" | "planning" | "ready" | "building"
export interface WorkflowState {
  sessionID: string
  phase: Phase
  busy: boolean
  implementationModel: ModelRef | null
  canonicalDirectory: string
  error?: string
}
export interface SessionSnapshot {
  id: string
  parentID?: string
  agent?: string
  busy: boolean
  canonicalDirectory: string
}
export interface WorkflowHost {
  inspect(sessionID: string): Promise<SessionSnapshot>
  empty(sessionID: string): Promise<boolean>
  profile(directory: string): Promise<Profile>
  validate(model: ModelRef): Promise<void>
  create(model: ModelRef): Promise<string>
  switchAgent(sessionID: string, agent: string): Promise<void>
  switchModel(sessionID: string, model: ModelRef): Promise<void>
  prompt(sessionID: string, text: string): Promise<void>
  interrupt(sessionID: string): Promise<void>
}
type Managed = { phase: Exclude<Phase, "unmanaged">; profile: Profile; revision: number; error?: string }
export function createWorkflow(host: WorkflowHost) {
  const managed = new Map<string, Managed>()
  const locks = new Set<string>()
  const state = async (sessionID: string): Promise<WorkflowState> => {
    const session = await host.inspect(sessionID)
    const record = managed.get(sessionID)
    return {
      sessionID, phase: record?.phase ?? "unmanaged",
      busy: session.busy || locks.has(sessionID),
      implementationModel: record?.profile.build ?? null,
      canonicalDirectory: session.canonicalDirectory,
      ...(record?.error ? { error: record.error } : {}),
    }
  }
  const locked = async (sessionID: string, action: () => Promise<void>) => {
    if (locks.has(sessionID)) return state(sessionID)
    locks.add(sessionID)
    try {
      await action()
      const record = managed.get(sessionID)
      if (record) delete record.error
    } catch (error) {
      const record = managed.get(sessionID)
      if (!record) throw error
      record.error = error instanceof Error ? error.message : String(error)
    } finally {
      locks.delete(sessionID)
    }
    return state(sessionID)
  }
  const startPlan = (sessionID: string) => locked(sessionID, async () => {
    if (managed.has(sessionID)) return
    const session = await host.inspect(sessionID)
    if (session.parentID || session.busy || !await host.empty(sessionID)) {
      throw new Error("Start Plan requires an empty, idle, top-level conversation.")
    }
    const profile = await host.profile(session.canonicalDirectory)
    await host.validate(profile.plan)
    await host.switchAgent(sessionID, agents.plan)
    await host.switchModel(sessionID, profile.plan)
    managed.set(sessionID, { phase: "planning", profile: structuredClone(profile), revision: 0 })
  })
  return {
    state, startPlan,
    async newPlan(directory: string) {
      const profile = await host.profile(directory)
      await host.validate(profile.plan)
      const sessionID = await host.create(profile.plan)
      managed.set(sessionID, { phase: "planning", profile: structuredClone(profile), revision: 0 })
      return state(sessionID)
    },
    invalidate(sessionID: string) {
      const record = managed.get(sessionID)
      if (record) record.revision++
      if (record?.phase === "ready") record.phase = "planning"
    },
    revision(sessionID: string) { return managed.get(sessionID)?.revision },
    async ready(sessionID: string, agent: string, revision: number) {
      const session = await host.inspect(sessionID)
      const record = managed.get(sessionID)
      if (agent !== agents.plan || session.agent !== agents.plan || session.parentID ||
          !record || record.revision !== revision || record.phase === "building" || locks.has(sessionID)) {
        throw new Error("Only this conversation's managed primary Plan can signal readiness.")
      }
      record.phase = "ready"
    },
    implement(sessionID: string) {
      return locked(sessionID, async () => {
        const record = managed.get(sessionID)
        const session = await host.inspect(sessionID)
        if (!record || record.phase !== "ready") throw new Error("The plan is not ready.")
        if (session.busy) throw new Error("Wait for Plan to finish before implementing.")
        await host.validate(record.profile.build)
        // Consume readiness before side effects. An uncertain admission is never automatically retried.
        record.phase = "building"
        await host.switchAgent(sessionID, agents.build)
        await host.switchModel(sessionID, record.profile.build)
        await host.prompt(sessionID, "Implement the agreed plan above. Verify the changes and report the outcome.")
      })
    },
    backToPlan(sessionID: string) {
      return locked(sessionID, async () => {
        const record = managed.get(sessionID)
        if (!record) throw new Error("This conversation is not managed by Plan & Build.")
        await host.validate(record.profile.plan)
        if ((await host.inspect(sessionID)).busy) await host.interrupt(sessionID)
        await host.switchAgent(sessionID, agents.plan)
        await host.switchModel(sessionID, record.profile.plan)
        record.phase = "planning"
        record.revision++
      })
    },
  }
}
