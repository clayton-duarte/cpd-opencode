import type { ModelRef, Preferences, Profile, Role } from "./profiles"

export const roles: Role[] = ["plan", "build", "quick", "deep"]
export const roleNames: Record<Role, string> = {
  plan: "Planning", build: "Implementation", quick: "Quick", deep: "Deep",
}
export type InventoryModel = { providerID: string; id: string; name: string; variants?: readonly string[] }
export type Draft = { version: 1; defaults: Partial<Profile>; rules: Preferences["rules"] }

export function settingsConnection<Client, Location>(
  session: { server: { name: string; readonly client: Client }; location?: Location } | undefined,
  desktopClient: () => Client,
) {
  // Settings is a global route: a mounted conversation may no longer exist.
  const server = session?.server
  const location = session?.location
  return {
    client: () => server ? server.client : desktopClient(),
    options: location ? { location } : undefined,
    name: server?.name ?? "Desktop server",
  }
}

export function errorMessage(error: unknown): string {
  const seen = new Set<unknown>()
  const message = (value: unknown): string | undefined => {
    if (typeof value === "string") return value.trim() || undefined
    if (!value || typeof value !== "object" || seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    if (typeof record.message === "string" && record.message.trim()) return record.message
    return message(record.error) ?? message(record.cause)
  }
  return message(error) ?? "Plan & Build request failed. Check the server connection and try again."
}

export function recoveryAction(view: { recoveryRequired: boolean; busy: boolean }) {
  if (!view.recoveryRequired) return
  return {
    label: view.busy ? "Stop work and recover Plan" : "Recover Plan",
    title: "Restore Plan without submitting a prompt or undoing changes already made.",
  }
}

export function workflowWarning(state: { error?: string } | undefined) {
  if (!state?.error) return
  return {
    label: "Plan & Build needs attention",
    title: state.error,
    tone: "warning" as const,
  }
}

export function draftFrom(preferences: Preferences | null): Draft {
  return preferences ? structuredClone(preferences) : { version: 1, defaults: {}, rules: [] }
}

export function completePreferences(draft: Draft): Preferences | undefined {
  const { plan, build, quick, deep } = draft.defaults
  if (!plan || !build || !quick || !deep) return
  return { version: 1, defaults: { plan, build, quick, deep }, rules: draft.rules }
}

export function modelKey(model: ModelRef | undefined): string {
  return model ? JSON.stringify([model.providerID, model.id, model.variant ?? null]) : ""
}

export function modelLabel(model: ModelRef): string {
  return `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}`
}

export function modelOptions(models: readonly InventoryModel[], current?: ModelRef) {
  const options = models.flatMap((model) =>
    [undefined, ...(model.variants ?? [])].map((variant) => {
      const ref: ModelRef = { providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) }
      return {
        ref, value: modelKey(ref),
        label: `${model.name} — ${modelLabel(ref)}`,
        unavailable: false,
      }
    }),
  )
  if (current && !options.some((option) => option.value === modelKey(current))) {
    options.unshift({
      ref: current, value: modelKey(current),
      label: `Unavailable: ${modelLabel(current)}`, unavailable: true,
    })
  }
  return options
}
