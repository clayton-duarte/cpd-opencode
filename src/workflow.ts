import type { ModelRef, Profile } from "./profiles.ts"

export const agents = { plan: "cpd-plan", build: "cpd-build", quick: "cpd-quick", deep: "cpd-deep" } as const
export type Phase = "unmanaged" | "planning" | "ready" | "building"
export interface WorkflowState {
  sessionID: string
  phase: Phase
  busy: boolean
  recoveryRequired: boolean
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
  model?: ModelRef
  execution?: number
  outcome?: "succeeded" | "failed" | "interrupted"
}
export interface WorkflowHost {
  inspect(sessionID: string): Promise<SessionSnapshot>
  empty(sessionID: string): Promise<boolean>
  profile(directory: string): Promise<Profile>
  validate(model: ModelRef): Promise<void>
  create(model: ModelRef): Promise<string>
  switchAgent(sessionID: string, agent: string): Promise<void>
  switchModel(sessionID: string, model: ModelRef): Promise<void>
  prompt(sessionID: string, text: string, admissionID: string): Promise<void>
  interrupt(sessionID: string): Promise<void>
  load?(sessionID: string): Promise<WorkflowRecord | undefined>
  save?(sessionID: string, record: WorkflowRecord): Promise<void>
}
export type WorkflowRecord = {
  phase: Exclude<Phase, "unmanaged">; profile: Profile; revision: number; error?: string
  pending?: { revision: number; execution: number }
  readyExecution?: number
  blocked?: boolean
  selection?: "selecting" | "admitting"
}
export function createWorkflow(host: WorkflowHost) {
  const managed = new Map<string, WorkflowRecord>()
  const locks = new Set<string>()
  const admissions = new Map<string, { id: string; revision: number }>()
  const loads = new Map<string, Promise<void>>()
  const writes = new Map<string, Promise<void>>()
  const save = async (sessionID: string) => {
    const record = managed.get(sessionID)
    if (!record || !host.save) return
    const snapshot = structuredClone(record)
    const next = (writes.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(() => host.save!(sessionID, snapshot))
    writes.set(sessionID, next)
    await next
  }
  const load = (sessionID: string) => {
    if (!loads.has(sessionID)) loads.set(sessionID, (async () => {
      const record = await host.load?.(sessionID)
      if (!record || managed.has(sessionID)) return
      // Never revive a ready signal or an uncertain implementation admission after reload.
      record.phase = record.phase === "building" ? "building" : "planning"
      record.revision++
      delete record.pending
      delete record.readyExecution
      if (record.selection) record.blocked = true
      delete record.selection
      if (record.blocked && !record.error) record.error = "Model selection needs recovery. Use Back to Plan before sending another prompt."
      managed.set(sessionID, record)
      await save(sessionID)
    })())
    return loads.get(sessionID)!
  }
  const reconcile = async (sessionID: string, session: SessionSnapshot) => {
    const record = managed.get(sessionID)
    if (record?.phase === "ready" && (session.busy || record.readyExecution !== session.execution || session.outcome !== "succeeded")) {
      record.phase = "planning"
      delete record.readyExecution
      await save(sessionID)
    }
    if (!record?.pending || session.busy) return
    const pending = record.pending
    if (session.execution !== pending.execution || pending.revision !== record.revision || session.outcome !== "succeeded") {
      record.phase = "planning"
      record.error = "Planner did not finish successfully; readiness was cleared."
    } else {
      record.phase = "ready"
      record.readyExecution = session.execution
      delete record.error
    }
    delete record.pending
    await save(sessionID)
  }
  const state = async (sessionID: string): Promise<WorkflowState> => {
    await load(sessionID)
    const session = await host.inspect(sessionID)
    await reconcile(sessionID, session)
    const record = managed.get(sessionID)
    let implementationModel: ModelRef | null = null
    let settingsError: string | undefined
    if (record?.phase === "building") {
      implementationModel = session.model ?? null
    } else if (record) {
      try { implementationModel = (await host.profile(session.canonicalDirectory)).build }
      catch (error) { settingsError = error instanceof Error ? error.message : String(error) }
    }
    const recoveryRequired = record?.blocked === true
    const recoveryError = recoveryRequired ? record?.error || "Model selection needs recovery. Use Back to Plan before sending another prompt." : undefined
    return {
      sessionID, phase: record?.phase ?? "unmanaged",
      busy: session.busy || locks.has(sessionID),
      recoveryRequired,
      implementationModel,
      canonicalDirectory: session.canonicalDirectory,
      ...(record?.error || recoveryError || settingsError ? { error: record?.error || recoveryError || settingsError } : {}),
    }
  }
  const locked = async (sessionID: string, action: () => Promise<void>) => {
    if (locks.has(sessionID)) return state(sessionID)
    locks.add(sessionID)
    try {
      await load(sessionID)
      await action()
      const record = managed.get(sessionID)
      if (record && !record.blocked) delete record.error
    } catch (error) {
      const record = managed.get(sessionID)
      if (!record) throw error
      record.error = (error instanceof Error ? error.message : String(error)) +
        (record.blocked ? " Model selection is blocked; use Back to Plan to recover." : "")
    } finally {
      try { await save(sessionID) }
      finally { locks.delete(sessionID); admissions.delete(sessionID) }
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
    const record: WorkflowRecord = {
      phase: "planning", profile: structuredClone(profile), revision: 0,
      blocked: true, selection: "selecting",
    }
    managed.set(sessionID, record)
    await save(sessionID)
    const unchanged = () => {
      if (record.revision !== 0) throw new Error("Start Plan cancelled by a concurrent prompt.")
    }
    try {
      unchanged()
      await host.switchAgent(sessionID, agents.plan)
      unchanged()
      await host.switchModel(sessionID, profile.plan)
      unchanged()
      delete record.blocked
      delete record.selection
    } catch (error) {
      // Even a successful rollback leaves this explicit adoption blocked until recovery.
      // The durable record must exist before the first non-transactional selection change.
      if (session.agent && session.model) {
        try {
          await host.switchAgent(sessionID, session.agent)
          await host.switchModel(sessionID, session.model)
          delete record.selection
        } catch { /* Keep the persistent block when restoration is uncertain. */ }
      }
      throw error
    }
  })
  return {
    state, startPlan,
    async newPlan(directory: string) {
      const profile = await host.profile(directory)
      await host.validate(profile.plan)
      const sessionID = await host.create(profile.plan)
      managed.set(sessionID, { phase: "planning", profile: structuredClone(profile), revision: 0 })
      await save(sessionID)
      return state(sessionID)
    },
    async invalidate(sessionID: string) {
      await load(sessionID)
      const record = managed.get(sessionID)
      if (record) record.revision++
      if (record) delete record.pending
      if (record) delete record.readyExecution
      if (record?.phase === "ready") record.phase = "planning"
      await save(sessionID)
    },
    revision(sessionID: string) { return managed.get(sessionID)?.revision },
    async assertRunnable(sessionID: string) {
      await load(sessionID)
      const record = managed.get(sessionID)
      if (record?.blocked || record?.selection === "selecting") throw new Error("Model selection is blocked. Use Back to Plan to recover before sending another prompt.")
    },
    async admit(sessionID: string, admissionID?: string) {
      await load(sessionID)
      const expected = admissions.get(sessionID)
      if (admissionID && expected?.id === admissionID && expected.revision === managed.get(sessionID)?.revision) return
      const record = managed.get(sessionID)
      if (record) {
        record.revision++
        delete record.pending
        delete record.readyExecution
        if (record.phase === "ready") record.phase = "planning"
        await save(sessionID)
      }
      if (locks.has(sessionID)) throw new Error("Plan & Build selection was cancelled by a concurrent prompt. Retry after the action finishes.")
      if (record?.blocked) throw new Error("Model selection is blocked. Use Back to Plan to recover.")
    },
    async ready(sessionID: string, agent: string, revision: number) {
      await load(sessionID)
      const session = await host.inspect(sessionID)
      const record = managed.get(sessionID)
      if (agent !== agents.plan || session.agent !== agents.plan || session.parentID ||
          !record || record.revision !== revision || record.phase === "building" || locks.has(sessionID) ||
          !session.busy || session.execution === undefined) {
        throw new Error("Only this conversation's managed primary Plan can signal readiness.")
      }
      record.pending = { revision, execution: session.execution }
      record.phase = "planning"
      await save(sessionID)
    },
    implement(sessionID: string) {
      return locked(sessionID, async () => {
        const record = managed.get(sessionID)
        const session = await host.inspect(sessionID)
        await reconcile(sessionID, session)
        if (!record || record.phase !== "ready") throw new Error("The plan is not ready.")
        if (session.busy) throw new Error("Wait for Plan to finish before implementing.")
        const revision = record.revision
        const unchanged = () => {
          if (record.revision !== revision) throw new Error("Implementation cancelled: a newer prompt changed the plan.")
        }
        const profile = await host.profile(session.canonicalDirectory)
        unchanged()
        await host.validate(profile.build)
        unchanged()
        record.profile = structuredClone(profile)
        // Consume readiness before side effects. An uncertain admission is never automatically retried.
        record.phase = "building"
        record.selection = "selecting"
        await save(sessionID)
        let admissionAttempted = false
        try {
          unchanged()
          await host.switchAgent(sessionID, agents.build)
          unchanged()
          await host.switchModel(sessionID, record.profile.build)
          unchanged()
          record.selection = "admitting"
          await save(sessionID)
          unchanged()
          const admissionID = globalThis.crypto.randomUUID()
          admissions.set(sessionID, { id: admissionID, revision })
          admissionAttempted = true
          await host.prompt(sessionID, "Implement the agreed plan above. Verify the changes and report the outcome.", admissionID)
          delete record.selection
        } catch (error) {
          delete record.pending
          if (!admissionAttempted && session.agent && session.model) {
            try {
              await host.switchAgent(sessionID, session.agent)
              await host.switchModel(sessionID, session.model)
              record.phase = "planning"
              delete record.selection
            } catch {
              record.blocked = true
              record.error = "Model switch and restoration failed. Back to Plan is required."
            }
          } else {
            record.blocked = true
          }
          throw error
        }
      })
    },
    backToPlan(sessionID: string) {
      return locked(sessionID, async () => {
        const record = managed.get(sessionID)
        if (!record) throw new Error("This conversation is not managed by Plan & Build.")
        const session = await host.inspect(sessionID)
        // Revoke the old signal before interruption, even if interruption itself fails.
        delete record.pending
        delete record.readyExecution
        record.revision++
        if (record.phase !== "building") record.phase = "planning"
        await save(sessionID)
        if (session.busy) await host.interrupt(sessionID)
        const profile = await host.profile(session.canonicalDirectory)
        await host.validate(profile.plan)
        record.profile = structuredClone(profile)
        record.blocked = true
        record.selection = "selecting"
        await save(sessionID)
        await host.switchAgent(sessionID, agents.plan)
        await host.switchModel(sessionID, record.profile.plan)
        record.phase = "planning"
        record.revision++
        delete record.blocked
        delete record.selection
      })
    },
  }
}
