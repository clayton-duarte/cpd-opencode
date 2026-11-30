import { test } from "node:test"
import assert from "node:assert/strict"
import { agents, createWorkflow, type WorkflowHost, type WorkflowRecord } from "../src/workflow.ts"
import type { Profile } from "../src/profiles.ts"

const profile: Profile = Object.fromEntries(["plan", "build", "quick", "deep"].map(role => [
  role, { providerID: role === "build" ? "other" : "provider", id: role },
])) as Profile
function fixture() {
  const calls: string[] = []
  const session = {
    id: "one", busy: false, agent: "plan", model: profile.plan, canonicalDirectory: "/project",
    parentID: undefined as string | undefined, execution: 1,
    outcome: undefined as "succeeded" | "failed" | "interrupted" | undefined,
  }
  let empty = true
  let invalid = false
  let failSwitch = false
  let currentProfile = structuredClone(profile)
  const durable = new Map<string, WorkflowRecord>()
  const host: WorkflowHost = {
    async inspect() { return { ...session } },
    async empty() { return empty },
    async profile() { return currentProfile },
    async validate() { if (invalid) throw new Error("Unavailable model") },
    async create(model) { calls.push(`create:${model.id}`); session.agent = agents.plan; return "one" },
    async switchAgent(_id, agent) { calls.push(`agent:${agent}`); session.agent = agent },
    async switchModel(_id, model) {
      calls.push(`model:${model.providerID}/${model.id}`)
      if (failSwitch && model.id === "build") throw new Error("Switch failed")
      session.model = model
    },
    async prompt() { calls.push("prompt"); empty = false },
    async interrupt() { calls.push("interrupt"); session.busy = false },
    async load(id) { return structuredClone(durable.get(id)) },
    async save(id, record) { durable.set(id, structuredClone(record)) },
  }
  const workflow = createWorkflow(host)
  return {
    workflow, host, session, calls, durable,
    async signal(revision = workflow.revision("one")!) {
      session.busy = true
      session.execution++
      await workflow.ready("one", agents.plan, revision)
    },
    async ready(revision = workflow.revision("one")!) {
      session.busy = true
      session.execution++
      await workflow.ready("one", agents.plan, revision)
      session.busy = false
      session.outcome = "succeeded"
      await workflow.state("one")
    },
    changeProfile(next: Profile) { currentProfile = structuredClone(next) },
    unavailable() { invalid = true }, failSwitch() { failSwitch = true }, notEmpty() { empty = false },
  }
}

test("native and existing conversations remain unmanaged", async () => {
  const f = fixture()
  assert.equal((await f.workflow.state("one")).phase, "unmanaged")
  assert.equal((await f.workflow.state("one")).recoveryRequired, false)
  f.notEmpty()
  await assert.rejects(f.workflow.startPlan("one"), /empty/)
  assert.deepEqual(f.calls, [])
})
test("new Plan is created with explicit model before any prompt", async () => {
  const f = fixture()
  const state = await f.workflow.newPlan("/project")
  assert.equal(state.phase, "planning")
  assert.deepEqual(f.calls, ["create:plan"])
})
test("idle is not ready; only primary Plan can signal readiness", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  assert.equal((await f.workflow.implement("one")).phase, "planning")
  await assert.rejects(f.workflow.ready("one", agents.quick, 0))
  f.session.parentID = "parent"
  await assert.rejects(f.workflow.ready("one", agents.plan, 0))
  f.session.parentID = undefined
  await f.ready()
  assert.equal((await f.workflow.state("one")).phase, "ready")
})
test("new prompt invalidates ready and stale tool snapshots", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  await f.workflow.invalidate("one")
  assert.equal((await f.workflow.state("one")).phase, "planning")
  await assert.rejects(f.workflow.ready("one", agents.plan, 0))
  await f.ready(1)
})
test("duplicate clicks switch cross-provider before exactly one prompt", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.calls.length = 0
  await Promise.all([f.workflow.implement("one"), f.workflow.implement("one")])
  assert.deepEqual(f.calls, [`agent:${agents.build}`, "model:other/build", "prompt"])
  await f.workflow.implement("one")
  assert.equal(f.calls.filter(call => call === "prompt").length, 1)
})
test("busy Plan cannot implement", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.session.busy = true
  const state = await f.workflow.implement("one")
  assert.match(state.error!, /not ready/)
  assert.equal(state.phase, "planning")
  assert.ok(!f.calls.includes("prompt"))
})
test("missing model has no fallback and no implementation side effects", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.calls.length = 0
  f.unavailable()
  assert.match((await f.workflow.implement("one")).error!, /Unavailable/)
  assert.deepEqual(f.calls, [])
})
test("failed switch consumes readiness and cannot admit a prompt on retry", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.failSwitch()
  assert.match((await f.workflow.implement("one")).error!, /Switch failed/)
  assert.equal(f.session.agent, agents.plan)
  assert.deepEqual(f.session.model, profile.plan)
  assert.equal((await f.workflow.state("one")).phase, "planning")
  await f.workflow.implement("one")
  assert.ok(!f.calls.includes("prompt"))
})
test("busy Back to Plan interrupts first and sends no prompt", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  await f.workflow.implement("one")
  f.calls.length = 0
  f.session.busy = true
  assert.equal((await f.workflow.backToPlan("one")).phase, "planning")
  assert.deepEqual(f.calls, ["interrupt", `agent:${agents.plan}`, "model:provider/plan"])
})

for (const outcome of ["failed", "interrupted"] as const) test(`planner ${outcome} after ready signal clears readiness`, async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.signal()
  assert.equal((await f.workflow.state("one")).phase, "planning")
  f.session.busy = false
  f.session.outcome = outcome
  const state = await f.workflow.state("one")
  assert.equal(state.phase, "planning")
  assert.match(state.error!, /did not finish successfully/)
  await f.workflow.implement("one")
  assert.ok(!f.calls.includes("prompt"))
})
test("ready signal requires successful finish of the exact execution", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.signal()
  f.session.execution++
  f.session.busy = false
  f.session.outcome = "succeeded"
  assert.equal((await f.workflow.state("one")).phase, "planning")
})
test("each explicit handoff resolves current preferences without a save mutating the session", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  const next = structuredClone(profile)
  next.build = { providerID: "new", id: "new-build" }
  next.plan = { providerID: "new", id: "new-plan" }
  f.changeProfile(next)
  assert.deepEqual(f.session.model, profile.plan)
  assert.deepEqual((await f.workflow.state("one")).implementationModel, next.build)
  await f.workflow.implement("one")
  assert.deepEqual(f.session.model, next.build)
  await f.workflow.backToPlan("one")
  assert.deepEqual(f.session.model, next.plan)
})
test("stop-and-return interrupts even when Plan model is unavailable", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  await f.workflow.implement("one")
  f.session.busy = true
  f.unavailable()
  f.calls.length = 0
  const state = await f.workflow.backToPlan("one")
  assert.equal(f.session.busy, false)
  assert.deepEqual(f.calls, ["interrupt"])
  assert.match(state.error!, /Unavailable/)
})
for (const boundary of ["profile", "validate", "switchAgent", "switchModel"] as const) test(`concurrent prompt during ${boundary} aborts implementation admission`, async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  const original = f.host[boundary].bind(f.host) as (...args: unknown[]) => Promise<unknown>
  let invoked = false
  Object.assign(f.host, {
    [boundary]: async (...args: unknown[]) => {
      const result = await original(...args)
      if (!invoked) {
        invoked = true
        await assert.rejects(f.workflow.admit("one"), /concurrent prompt/)
      }
      return result
    },
  })
  const state = await f.workflow.implement("one")
  assert.match(state.error!, /newer prompt/)
  assert.ok(!f.calls.includes("prompt"))
  assert.deepEqual(f.session.model, profile.plan)
  assert.equal(f.session.agent, agents.plan)
})
test("an uncertain prompt failure is blocked, never automatically retried", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.host.prompt = async () => { f.calls.push("prompt"); throw new Error("Admission response lost") }
  await f.workflow.implement("one")
  await assert.rejects(f.workflow.assertRunnable("one"), /blocked/)
  await assert.rejects(f.workflow.admit("one"), /blocked/)
  await f.workflow.implement("one")
  assert.equal(f.calls.filter(item => item === "prompt").length, 1)
  await f.workflow.backToPlan("one")
  await f.workflow.assertRunnable("one")
})
test("reload restores management but never restores readiness or retries Build admission", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  const recovered = createWorkflow(f.host)
  assert.equal((await recovered.state("one")).phase, "planning")
  assert.ok(recovered.revision("one")! > 0)
  await recovered.ready("one", agents.plan, 0).then(() => assert.fail("stale revision accepted"), () => {})
  // Restore the original live snapshot to exercise the separate building recovery path.
  await f.workflow.implement("one")
  const recoveredBuild = createWorkflow(f.host)
  assert.equal((await recoveredBuild.state("one")).phase, "building")
  await recoveredBuild.implement("one")
  assert.equal(f.calls.filter(item => item === "prompt").length, 1)
})
test("own implementation admission bypasses invalidation only with the exact expected token", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.host.prompt = async (_id, _text, token) => { await f.workflow.admit("one", token); f.calls.push("prompt") }
  assert.equal((await f.workflow.implement("one")).phase, "building")
  assert.equal(f.calls.filter(item => item === "prompt").length, 1)
})
test("failed restoration blocks manual execution and survives reload", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.host.switchModel = async () => { throw new Error("Model switching unavailable") }
  const state = await f.workflow.implement("one")
  assert.match(state.error!, /blocked/)
  assert.equal(f.session.agent, agents.plan)
  assert.deepEqual(f.session.model, profile.plan)
  await assert.rejects(f.workflow.admit("one"), /blocked/)
  await assert.rejects(f.workflow.assertRunnable("one"), /blocked/)
  const recovered = createWorkflow(f.host)
  const recoveredState = await recovered.state("one")
  assert.equal(recoveredState.recoveryRequired, true)
  assert.match(recoveredState.error!, /Back to Plan/)
  await assert.rejects(recovered.assertRunnable("one"), /blocked/)
  assert.ok(!f.calls.includes("prompt"))
})
test("recovery during unfinished selection is blocked even without a persisted error", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  f.durable.set("one", {
    phase: "building", revision: 1, profile, selection: "selecting",
  })
  const recovered = createWorkflow(f.host)
  const state = await recovered.state("one")
  assert.equal(state.recoveryRequired, true)
  assert.match(state.error!, /Back to Plan/)
  await assert.rejects(recovered.assertRunnable("one"), /blocked/)
  await assert.rejects(recovered.admit("one"), /blocked/)
  await recovered.backToPlan("one")
  await recovered.assertRunnable("one")
})
test("a later execution without a new ready signal cannot inherit previous readiness", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.ready()
  f.session.execution++
  f.session.outcome = "failed"
  assert.equal((await f.workflow.state("one")).phase, "planning")
})
test("failed Start Plan restores the previous selection and blocks manual admission across reload", async () => {
  const f = fixture()
  f.session.agent = "previous-agent"
  f.session.model = { providerID: "previous-provider", id: "previous-model" }
  const oldModel = structuredClone(f.session.model)
  const switchModel = f.host.switchModel
  f.host.switchModel = async (id, model) => {
    if (model.id === "plan") throw new Error("Plan selection failed")
    await switchModel(id, model)
  }
  const state = await f.workflow.startPlan("one")
  assert.match(state.error!, /Plan selection failed.*blocked/)
  assert.equal(state.recoveryRequired, true)
  assert.equal(f.session.agent, "previous-agent")
  assert.deepEqual(f.session.model, oldModel)
  await assert.rejects(f.workflow.admit("one"), /blocked/)
  const recovered = createWorkflow(f.host)
  const restoredState = await recovered.state("one")
  assert.equal(restoredState.recoveryRequired, true)
  assert.match(restoredState.error!, /Back to Plan/)
  await assert.rejects(recovered.admit("one"), /blocked/)
  await assert.rejects(recovered.assertRunnable("one"), /blocked/)
  assert.ok(!f.calls.includes("prompt"))
  f.host.switchModel = switchModel
  const restored = await recovered.backToPlan("one")
  assert.equal(restored.phase, "planning")
  assert.equal(restored.recoveryRequired, false)
  assert.equal(restored.error, undefined)
  await recovered.admit("one")
  await recovered.assertRunnable("one")
  assert.equal(f.session.agent, agents.plan)
  assert.deepEqual(f.session.model, profile.plan)
})
test("failed Start Plan with failed restoration retains a durable guard on the partial selection", async () => {
  const f = fixture()
  f.host.switchModel = async () => { throw new Error("All model switches failed") }
  await f.workflow.startPlan("one")
  assert.equal(f.session.agent, "plan")
  const recovered = createWorkflow(f.host)
  await assert.rejects(recovered.admit("one"), /blocked/)
  assert.ok(!f.calls.includes("prompt"))
})
