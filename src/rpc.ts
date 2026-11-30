import { Rpc } from "@opencode/plugin/rpc"
import type { Preferences } from "./profiles.ts"
import type { WorkflowState } from "./workflow.ts"

export interface AvailableModel {
  providerID: string
  id: string
  name: string
  variants?: string[]
}
export interface Settings { preferences: Preferences | null; models: AvailableModel[] }
const empty = { type: "object", additionalProperties: false } as const
const session = {
  type: "object", properties: { sessionID: { type: "string", minLength: 1 } },
  required: ["sessionID"], additionalProperties: false,
} as const
// JSON schemas validate at the RPC boundary; exported interfaces are convenient for UI consumers.
const model = {
  type: "object",
  properties: { providerID: { type: "string" }, id: { type: "string" }, variant: { type: "string" } },
  required: ["providerID", "id"], additionalProperties: false,
} as const
const state = {
  type: "object",
  properties: {
    sessionID: { type: "string" }, phase: { enum: ["unmanaged", "planning", "ready", "building"] },
    busy: { type: "boolean" }, recoveryRequired: { type: "boolean" }, canonicalDirectory: { type: "string" },
    implementationModel: { anyOf: [model, { type: "null" }] }, error: { type: "string" },
  },
  required: ["sessionID", "phase", "busy", "recoveryRequired", "canonicalDirectory", "implementationModel"],
  additionalProperties: false,
} as const
const settings = {
  type: "object",
  properties: { preferences: { anyOf: [{ type: "object" }, { type: "null" }] }, models: { type: "array", items: { type: "object" } } },
  required: ["preferences", "models"], additionalProperties: false,
} as const
export type { WorkflowState }
export const PlanBuild = Rpc.define({
  id: "cpd-plan-build",
  methods: {
    getSettings: { input: empty, output: settings },
    saveSettings: {
      input: { type: "object", properties: { preferences: {} }, required: ["preferences"], additionalProperties: false },
      output: settings,
    },
    getState: { input: session, output: state },
    startPlan: { input: session, output: state },
    implement: { input: session, output: state },
    backToPlan: { input: session, output: state },
    newPlan: { input: empty, output: state },
  },
  events: { settingsChanged: { schema: empty } },
})
