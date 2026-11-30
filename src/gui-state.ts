import type { ModelRef, Preferences, Profile, Role } from "./profiles"
import type { Phase } from "./workflow"
import type { Settings } from "./rpc"

export const roles: Role[] = ["plan", "build", "quick", "deep"]
export const roleNames: Record<Role, string> = {
  plan: "Planning", build: "Implementation", quick: "Quick", deep: "Deep",
}
export type InventoryModel = { providerID: string; id: string; name: string; variants?: readonly string[] }
export type Draft = { version: 1; defaults: Partial<Profile>; rules: Preferences["rules"] }

export function workflowAction(phase: Phase) {
  if (phase === "ready") return "implement"
  if (phase === "building") return "backToPlan"
  if (phase === "unmanaged") return "newPlan"
  // Planning is already visible in the composer agent selector; no inert action pill.
}

export type SettingsServer<Client> = {
  readonly id: string; readonly name: string; readonly builtin: boolean
  readonly connected: boolean; readonly client: Client
}
export type SettingsServers<Client> = {
  list(): readonly string[]
  get(id: string): SettingsServer<Client> | undefined
}

export function initialSettingsServer<Client>(servers: SettingsServers<Client>, session?: { server: { id: string } }) {
  return session?.server.id ?? servers.list().find((id) => servers.get(id)?.builtin)
}

export function settingsConnection<Client>(servers: SettingsServers<Client>, id: string | undefined) {
  // Pin an explicit host key, never a client instance or another machine as fallback.
  const server = () => id === undefined ? undefined : servers.get(id)
  return {
    id,
    client: () => {
      const current = server()
      if (!current) throw new Error("The selected server is no longer configured. Choose a server in Plan & Build settings.")
      if (!current.connected) throw new Error(`${current.name} is offline. Reconnect it in Settings > Servers, then refresh Plan & Build settings.`)
      return current.client
    },
    // Omit location to use this server's default location. Preferences are machine-global.
    options: undefined,
    get name() { return server()?.name ?? id ?? "No server selected" },
    get connected() { return server()?.connected ?? false },
  }
}

export function settingsError(name: string, error: unknown) {
  return `${name}: ${errorMessage(error)} Ensure the Plan & Build server plugin is installed and enabled in this server's global OpenCode configuration, then refresh. No other server was used.`
}

export type SettingsEditorState = {
  serverID?: string; draft?: Draft; inventory: readonly InventoryModel[]; baseline: string
  error: string; loading: boolean; saving: boolean; switching: boolean; saved: boolean
}

// The async editor owns both the draft's machine and request lifetime. UI navigation
// cannot retarget a pending save or apply a previous machine's late inventory.
export function createSettingsEditor<Client>(
  servers: SettingsServers<Client>,
  initialServerID: string | undefined,
  rpc: { read(client: Client): Promise<Settings>; write(client: Client, preferences: Preferences): Promise<Settings> },
  changed: (state: SettingsEditorState) => void,
) {
  let state: SettingsEditorState = {
    serverID: initialServerID, inventory: [], baseline: "", error: "",
    loading: false, saving: false, switching: false, saved: false,
  }
  let revision = 0
  let disposed = false
  const update = (patch: Partial<SettingsEditorState>) => {
    if (disposed) return
    state = { ...state, ...patch }
    changed(state)
  }
  const connection = () => settingsConnection(servers, state.serverID)
  const dirty = () => !!state.draft && JSON.stringify(state.draft) !== state.baseline
  const persisted = (result: Settings, saved: boolean) => {
    const draft = draftFrom(result.preferences)
    update({ draft, inventory: result.models, baseline: JSON.stringify(draft), saved })
  }
  const load = async () => {
    if (disposed || state.loading || state.saving) return
    const target = connection()
    const request = ++revision
    update({ loading: true, error: "" })
    try {
      const result = await rpc.read(target.client())
      if (request === revision) persisted(result, false)
    } catch (error) {
      if (request === revision) update({ error: settingsError(target.name, error) })
    } finally {
      if (request === revision) update({ loading: false })
    }
  }
  return {
    get state() { return state },
    dirty,
    load,
    edit(edit: (draft: Draft) => Draft) {
      if (state.draft && !state.loading && !state.saving && !state.switching) {
        update({ draft: edit(state.draft), saved: false, error: "" })
      }
    },
    async select(id: string, confirm: (serverName: string) => Promise<boolean>) {
      if (disposed || id === state.serverID || state.saving || state.switching) return
      update({ switching: true })
      try {
        if (dirty() && !await confirm(connection().name)) return
        if (disposed) return
        revision++
        update({
          serverID: id, draft: undefined, inventory: [], baseline: "", saved: false, loading: false,
        })
        await load()
      } catch (error) {
        update({ error: errorMessage(error) })
      } finally {
        update({ switching: false })
      }
    },
    async save() {
      if (disposed || !state.draft || state.saving || state.loading || state.switching) return
      const preferences = completePreferences(state.draft)
      if (!preferences) { update({ error: "Choose all four default models before saving." }); return }
      const target = connection()
      const request = ++revision
      update({ saving: true, error: "" })
      try {
        const result = await rpc.write(target.client(), preferences)
        if (request === revision) persisted(result, true)
      } catch (error) {
        if (request === revision) update({ error: settingsError(target.name, error) })
      } finally {
        if (request === revision) update({ saving: false })
      }
    },
    dispose() { disposed = true; revision++ },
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
  return model ? JSON.stringify([model.providerID, model.id]) : ""
}

export function modelLabel(model: ModelRef): string {
  return `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}`
}

export function modelOptions(models: readonly InventoryModel[], current?: ModelRef) {
  const options = models.map((model) => {
    const ref: ModelRef = { providerID: model.providerID, id: model.id }
    return {
      ref, value: modelKey(ref), label: `${model.name} — ${modelLabel(ref)}`,
      title: model.name, description: modelLabel(ref), group: model.providerID, unavailable: false,
    }
  })
  if (current && !options.some((option) => option.value === modelKey(current))) {
    const ref = { providerID: current.providerID, id: current.id }
    options.unshift({
      ref, value: modelKey(ref),
      label: `Unavailable: ${modelLabel(ref)}`, title: `Unavailable: ${modelLabel(ref)}`,
      description: modelLabel(ref), group: ref.providerID, unavailable: true,
    })
  }
  return options
}

export function effortOptions(models: readonly InventoryModel[], current?: ModelRef) {
  const options: Array<{ value: string; label: string; unavailable: boolean }> = [
    { value: "", label: "Provider default", unavailable: false },
  ]
  const model = models.find((item) => item.providerID === current?.providerID && item.id === current?.id)
  for (const variant of model?.variants ?? []) options.push({ value: variant, label: variant, unavailable: false })
  if (current?.variant && !options.some((option) => option.value === current.variant)) {
    options.push({ value: current.variant, label: `Unavailable: ${current.variant}`, unavailable: true })
  }
  return options
}

export function selectModel(current: ModelRef | undefined, selected: ModelRef | undefined): ModelRef | undefined {
  if (!selected) return
  // Effort is a separate explicit choice. A different model starts at its provider defaults.
  if (modelKey(current) === modelKey(selected)) return { ...current! }
  return { providerID: selected.providerID, id: selected.id }
}

export function selectEffort(current: ModelRef | undefined, variant: string): ModelRef | undefined {
  if (!current) return
  return { providerID: current.providerID, id: current.id, ...(variant ? { variant } : {}) }
}
