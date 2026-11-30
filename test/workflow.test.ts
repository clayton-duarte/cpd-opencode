import { test } from "node:test"
import assert from "node:assert/strict"
import { agents, createWorkflow, type WorkflowHost } from "../src/workflow.ts"
import type { Profile } from "../src/profiles.ts"

const profile: Profile = Object.fromEntries(["plan", "build", "quick", "deep"].map(role => [
  role, { providerID: role === "build" ? "other" : "provider", id: role },
])) as Profile
function fixture() {
  const calls: string[] = []
  const session = { id: "one", busy: false, agent: "plan", canonicalDirectory: "/project", parentID: undefined as string | undefined }
  let empty = true
  let invalid = false
  let failSwitch = false
  const host: WorkflowHost = {
    async inspect() { return { ...session } },
    async empty() { return empty },
    async profile() { return profile },
    async validate() { if (invalid) throw new Error("Unavailable model") },
    async create(model) { calls.push(`create:${model.id}`); session.agent = agents.plan; return "one" },
    async switchAgent(_id, agent) { calls.push(`agent:${agent}`); session.agent = agent },
    async switchModel(_id, model) { calls.push(`model:${model.providerID}/${model.id}`); if (failSwitch) throw new Error("Switch failed") },
    async prompt() { calls.push("prompt"); empty = false },
    async interrupt() { calls.push("interrupt"); session.busy = false },
  }
  return { workflow: createWorkflow(host), session, calls, unavailable() { invalid = true }, failSwitch() { failSwitch = true }, notEmpty() { empty = false } }
}

test("native and existing conversations remain unmanaged", async () => {
  const f = fixture()
  assert.equal((await f.workflow.state("one")).phase, "unmanaged")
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
  await f.workflow.ready("one", agents.plan, 0)
  assert.equal((await f.workflow.state("one")).phase, "ready")
})
test("new prompt invalidates ready and stale tool snapshots", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.workflow.ready("one", agents.plan, 0)
  f.workflow.invalidate("one")
  assert.equal((await f.workflow.state("one")).phase, "planning")
  await assert.rejects(f.workflow.ready("one", agents.plan, 0))
  await f.workflow.ready("one", agents.plan, 1)
})
test("duplicate clicks switch cross-provider before exactly one prompt", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.workflow.ready("one", agents.plan, 0)
  f.calls.length = 0
  await Promise.all([f.workflow.implement("one"), f.workflow.implement("one")])
  assert.deepEqual(f.calls, [`agent:${agents.build}`, "model:other/build", "prompt"])
  await f.workflow.implement("one")
  assert.equal(f.calls.filter(call => call === "prompt").length, 1)
})
test("busy Plan cannot implement", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.workflow.ready("one", agents.plan, 0)
  f.session.busy = true
  const state = await f.workflow.implement("one")
  assert.match(state.error!, /finish/)
  assert.equal(state.phase, "ready")
  assert.ok(!f.calls.includes("prompt"))
})
test("missing model has no fallback and no implementation side effects", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.workflow.ready("one", agents.plan, 0)
  f.calls.length = 0
  f.unavailable()
  assert.match((await f.workflow.implement("one")).error!, /Unavailable/)
  assert.deepEqual(f.calls, [])
})
test("failed switch consumes readiness and cannot admit a prompt on retry", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.workflow.ready("one", agents.plan, 0)
  f.failSwitch()
  assert.match((await f.workflow.implement("one")).error!, /Switch failed/)
  await f.workflow.implement("one")
  assert.ok(!f.calls.includes("prompt"))
})
test("busy Back to Plan interrupts first and sends no prompt", async () => {
  const f = fixture()
  await f.workflow.startPlan("one")
  await f.workflow.ready("one", agents.plan, 0)
  await f.workflow.implement("one")
  f.calls.length = 0
  f.session.busy = true
  assert.equal((await f.workflow.backToPlan("one")).phase, "planning")
  assert.deepEqual(f.calls, ["interrupt", `agent:${agents.plan}`, "model:provider/plan"])
})
