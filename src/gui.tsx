import { Command, ComposerPill, Plugin, SettingsPage, createKeyed } from "@opencode/plugin/gui"
import { For, Index, Show, createEffect, createSignal, onCleanup } from "solid-js"
import type { ModelRef, Preferences, Role } from "./profiles"
import { PlanBuild, type Settings as ServerSettings, type WorkflowState } from "./rpc"
import {
  completePreferences, draftFrom, effortOptions, errorMessage, modelKey, modelLabel, modelOptions, recoveryAction, roleNames, roles, selectEffort, selectModel, settingsConnection, workflowWarning,
  type Draft, type InventoryModel,
} from "./gui-state"

export default Plugin.define({
  setup(ctx) {
    const ui = ctx.ui
    const [creating, setCreating] = createSignal(false)
    const newPlan = async (session: NonNullable<ReturnType<typeof ctx.sessions.current>>) => {
      const location = session.location
      if (!location || creating()) return
      setCreating(true)
      try {
        const result = await session.server.client.rpc(PlanBuild).newPlan({}, { location }) as WorkflowState
        if (result.error) throw new Error(result.error)
        ctx.tabs.open({ server: session.server.id, id: result.sessionID }, { focus: true })
      } catch (error) {
        ctx.toast.show({ title: "Could not create Plan", description: errorMessage(error), variant: "error" })
      } finally {
        setCreating(false)
      }
    }
    ctx.add(Command, (): Command => ({
      id: "new-plan",
      title: "New Plan",
      description: "Create a planning conversation in the current project's location",
      section: "session",
      enabled: !!ctx.sessions.current()?.location && !creating(),
      run: async () => {
        const session = ctx.sessions.current()
        if (session) await newPlan(session)
      },
    }))

    function Settings() {
      // Pin the server, not a routed conversation or a client that can go stale.
      const connection = settingsConnection(ctx.sessions.current(), () => ctx.client)
      const [draft, setDraft] = createSignal<Draft>()
      const [inventory, setInventory] = createSignal<readonly InventoryModel[]>([])
      const [baseline, setBaseline] = createSignal("")
      const [error, setError] = createSignal("")
      const [saving, setSaving] = createSignal(false)
      const [loading, setLoading] = createSignal(false)
      const [saved, setSaved] = createSignal(false)
      let revision = 0
      onCleanup(() => { revision++ })
      const dirty = () => !!draft() && JSON.stringify(draft()) !== baseline()
      const missingDefaults = () => roles.filter((role) => !draft()?.defaults[role])
      const edit = (update: (value: Draft) => Draft) => {
        setDraft((value) => value ? update(value) : value)
        setSaved(false)
        setError("")
      }
      const load = async () => {
        if (loading() || saving()) return
        const request = ++revision
        setLoading(true)
        setError("")
        try {
          const result = await connection.client().rpc(PlanBuild).getSettings({}, connection.options) as ServerSettings
          if (request !== revision) return
          const value = draftFrom(result.preferences)
          setInventory(result.models)
          setDraft(value)
          setBaseline(JSON.stringify(value))
          setSaved(false)
        } catch (error) {
          if (request === revision) setError(errorMessage(error))
        } finally {
          if (request === revision) setLoading(false)
        }
      }
      void load()
      const save = async () => {
        const value = draft()
        if (!value || saving() || loading()) return
        const preferences = completePreferences(value)
        if (!preferences) { setError("Choose all four default models before saving."); return }
        setSaving(true)
        setError("")
        const request = ++revision
        try {
          // Validation and persistence belong to the server, not browser-only preferences.
          const result = await connection.client().rpc(PlanBuild).saveSettings({ preferences }, connection.options) as ServerSettings
          if (request !== revision) return
          const persisted = draftFrom(result.preferences)
          setDraft(persisted)
          setInventory(result.models)
          setBaseline(JSON.stringify(persisted))
          setSaved(true)
        } catch (error) {
          if (request === revision) setError(errorMessage(error))
        } finally {
          if (request === revision) setSaving(false)
        }
      }
      function ModelSelect(props: { label: string; value?: ModelRef; inherit?: boolean; change(value?: ModelRef): void }) {
        const options = () => modelOptions(inventory(), props.value)
        const [picking, setPicking] = createSignal(false)
        const effort = () => effortOptions(inventory(), props.value)
        const selected = () => options().find((option) => option.value === modelKey(props.value))
        const pick = async () => {
          if (saving() || loading() || picking()) return
          setPicking(true)
          try {
            const choices = options().filter((option) => !option.unavailable).map(({ title, description, group, value }) => ({
              title, description, group, value,
            }))
            if (props.inherit) choices.unshift({ title: "Inherit", description: "Use the less-specific model and effort", group: "Override", value: "" })
            const value = await ctx.dialogs.select({
              title: `${props.label} — model`,
              placeholder: "Search models or providers",
              options: choices,
              current: modelKey(props.value),
            })
            if (value === undefined) return // Dismissal is not an inheritance/reset choice.
            props.change(selectModel(props.value, options().find((option) => option.value === value)?.ref))
          } catch (error) {
            setError(errorMessage(error))
          } finally {
            setPicking(false)
          }
        }
        return (
          <div style={{ display: "flex", gap: "12px", "align-items": "center", "flex-wrap": "wrap" }}>
            <ui.Button disabled={saving() || loading()} busy={picking()} onClick={() => void pick()}>
              {selected() ? `${selected()!.title} · ${selected()!.group}` : props.inherit ? "Inherit" : "Choose a model…"}
            </ui.Button>
            <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
              <span>Effort</span>
              <ui.Select label={`${props.label} effort`} options={effort()}
                value={props.value ? props.value.variant ?? "" : undefined}
                placeholder={props.inherit ? "Inherited" : "Provider default"}
                disabled={!props.value || saving() || loading() || picking()}
                invalid={effort().some((option) => option.value === props.value?.variant && option.unavailable)}
                onChange={(value) => props.change(selectEffort(props.value, value))} />
            </div>
          </div>
        )
      }
      const updateDefault = (role: Role, model?: ModelRef) => edit((value) => ({
        ...value, defaults: { ...value.defaults, [role]: model },
      }))
      const updateRule = (id: string, update: (rule: Preferences["rules"][number]) => Preferences["rules"][number]) =>
        edit((value) => ({ ...value, rules: value.rules.map((rule) => rule.id === id ? update(rule) : rule) }))
      return (
        <ui.SettingsLayout title="Plan & Build"
          description="Choose role models and project overrides. Credentials stay with OpenCode providers."
          actions={<ui.Button disabled={!dirty() || missingDefaults().length > 0 || saving() || loading()} onClick={() => void save()}>
            {saving() ? "Saving…" : "Save"}
          </ui.Button>}>
          <p role="status">{loading() ? "Loading…" : dirty() ? "Unsaved changes" : saved() ? "Saved" : ""}</p>
          <Show when={error()}><p role="alert">{error()}</p></Show>
          <ui.Button disabled={saving() || loading() || dirty()} onClick={() => void load()}>
            Refresh settings and model inventory
          </ui.Button>
          <Show when={dirty()}>
            <ui.Button disabled={saving() || loading()} onClick={() => void load()}>Discard unsaved changes</ui.Button>
          </Show>
          <Show when={draft()}>
            <p>Server: {connection.name}. Unavailable selections are kept; no model is silently substituted.</p>
            <Show when={missingDefaults().length > 0}>
              <p role="status">Choose all four defaults to enable Save. Missing: {missingDefaults().map((role) => roleNames[role]).join(", ")}.</p>
            </Show>
            <Show when={inventory().length === 0}>
              <p>No models available. Connect or enable a provider on this server, then refresh.</p>
            </Show>
            <p>Effort is optional. Provider default leaves the model's configured defaults unchanged.</p>
            <ui.SettingsSection title="Default models">
              <For each={roles}>{(role) =>
                <ui.SettingsRow id={`default-${role}`} title={roleNames[role]}>
                  <ModelSelect label={`${roleNames[role]} default model`} value={draft()?.defaults[role]}
                    change={(model) => updateDefault(role, model)} />
                </ui.SettingsRow>
              }</For>
            </ui.SettingsSection>
            <ui.SettingsSection title="Folder and exact-repository rules"
              footer={<ui.Button disabled={saving() || loading()} onClick={() => edit((value) => ({
                ...value, rules: [...value.rules, { id: crypto.randomUUID(), kind: "folder", path: "", models: {} }],
              }))}>Add rule</ui.Button>}>
              <ui.SettingsRow id="rules" title="Project routing"
                description="Folder rules cover descendants; repository rules match the exact canonical repository. Inherit keeps the less-specific choice." />
            </ui.SettingsSection>
            <Index each={draft()?.rules}>{(rule, index) =>
              <ui.SettingsSection title={`Rule ${index + 1}`}>
                <ui.SettingsRow title="Match">
                  <select aria-label={`Rule ${index + 1} kind`} value={rule().kind} disabled={saving() || loading()}
                    onChange={(event) => {
                      const kind = event.currentTarget.value === "repo" ? "repo" : "folder"
                      updateRule(rule().id, (value) => ({ ...value, kind }))
                    }}>
                    <option value="folder">Folder and descendants</option>
                    <option value="repo">Exact repository</option>
                  </select>
                </ui.SettingsRow>
                <ui.SettingsRow title="Path" description="Absolute path on the selected server">
                  <input aria-label={`Rule ${index + 1} path`} value={rule().path} disabled={saving() || loading()}
                    onInput={(event) => {
                      const path = event.currentTarget.value
                      updateRule(rule().id, (value) => ({ ...value, path }))
                    }} />
                </ui.SettingsRow>
                <For each={roles}>{(role) =>
                  <ui.SettingsRow title={roleNames[role]}>
                    <ModelSelect label={`Rule ${index + 1} ${roleNames[role]} model`} inherit value={rule().models[role]}
                      change={(model) => updateRule(rule().id, (value) => {
                        const models = { ...value.models }
                        if (model) models[role] = model
                        else delete models[role]
                        return { ...value, models }
                      })} />
                  </ui.SettingsRow>
                }</For>
                <ui.SettingsRow title="Remove rule">
                  <ui.Button disabled={saving() || loading()} onClick={() => edit((value) => ({
                    ...value, rules: value.rules.filter(({ id }) => id !== rule().id),
                  }))}>Remove rule {index + 1}</ui.Button>
                </ui.SettingsRow>
              </ui.SettingsSection>
            }</Index>
          </Show>
        </ui.SettingsLayout>
      )
    }
    ctx.add(SettingsPage, {
      id: "plan-build", title: "Plan & Build", icon: "settings-gear",
      entries: [
        ...roles.map((role) => ({ id: `default-${role}`, title: `${roleNames[role]} model`, keywords: "plan build defaults" })),
        { id: "rules", title: "Folder and repository rules", keywords: "project overrides inherit" },
      ],
      render: () => <Settings />,
    })

    createKeyed(() => ctx.sessions.current()?.visit, () => {
      const session = ctx.sessions.current()
      if (!session) return
      const { id, key, server } = session
      const [state, setState] = createSignal<WorkflowState>()
      const [pending, setPending] = createSignal(false)
      const [error, setError] = createSignal("")
      let revision = 0
      let disposed = false
      onCleanup(() => { disposed = true; revision++ })
      const refresh = async () => {
        const location = session.location
        if (!location) return
        const request = ++revision
        try {
          const value = await server.client.rpc(PlanBuild).getState({ sessionID: id }, { location }) as WorkflowState
          if (request === revision) { setState(value); setError("") }
        } catch (error) {
          if (request === revision) { setState(undefined); setError(errorMessage(error)) }
        }
      }
      const action = async (method: "implement" | "backToPlan") => {
        const location = session.location
        if (!location || pending() || disposed) return
        setPending(true)
        try {
          const result = await server.client.rpc(PlanBuild)[method]({ sessionID: id }, { location }) as WorkflowState
          if (result.error) throw new Error(result.error)
        } catch (error) {
          if (!disposed) {
            ctx.toast.show({ title: "Plan & Build action failed", description: errorMessage(error), variant: "error" })
          }
        } finally {
          if (!disposed) { await refresh(); setPending(false) }
        }
      }
      createEffect(() => {
        onCleanup(() => { revision++ })
        const location = session.location
        const connected = server.connected
        setState(undefined)
        if (!location || !connected) return
        // Preferences are server-global: a save in another location must refresh this preview too.
        onCleanup(server.client.rpc(PlanBuild).events.on("settingsChanged", () => void refresh()))
        const changed = (event: { data: { sessionID: string } }) => {
          if (event.data.sessionID === id) void refresh()
        }
        onCleanup(server.data.on("session.execution.started", changed))
        onCleanup(server.data.on("session.execution.succeeded", changed))
        onCleanup(server.data.on("session.execution.failed", changed))
        onCleanup(server.data.on("session.execution.interrupted", changed))
        onCleanup(server.data.on("session.agent.selected", changed))
        onCleanup(server.data.on("session.model.selected", changed))
        onCleanup(server.data.on("session.metadata.updated", changed))
        onCleanup(server.data.on("session.tool.success", changed))
        void refresh()
      })
      const recover = () => void refresh()
      window.addEventListener("focus", recover)
      onCleanup(() => window.removeEventListener("focus", recover))
      // Keep persisted workflow failures visible after reload/focus without hiding recovery actions.
      onCleanup(ctx.add(ComposerPill, {
        id: "plan-build-warning",
        show: (input) => {
          if (input.session.key !== key) return
          const warning = workflowWarning(state())
          if (!warning) return
          return {
            ...warning,
            rows: [
              { id: "error", label: warning.title, detail: "Use the workflow action to retry or return to Plan." },
              { id: "refresh", label: "Refresh workflow state", run: () => void refresh() },
              { id: "settings", label: "Open Plan & Build settings", run: () => ctx.layout.settings("plan-build") },
            ],
          }
        },
      }))
      onCleanup(ctx.add(ComposerPill, {
        id: "plan-build",
        show: (input) => {
          if (input.session.key !== key) return
          if (error()) return {
            label: "Plan & Build unavailable — Retry", tone: "danger",
            title: error(), run: () => void refresh(),
          }
          const value = state()
          if (!value) return
          if (pending()) return { label: "Updating Plan & Build…" }
          const recovery = recoveryAction(value)
          if (recovery) return { ...recovery, run: () => void action("backToPlan") }
          const implementation = value.implementationModel ? modelLabel(value.implementationModel) : "not configured"
          if (value.phase === "ready") return {
            label: `Implement — ${implementation}`, title: `Implement ready plan with ${implementation}`,
            run: value.busy ? undefined : () => void action("implement"),
          }
          if (value.phase === "building") return {
            label: value.busy ? "Stop build and return to Plan" : "Back to Plan",
            title: `Implementation: ${implementation}. Return to Plan without submitting a prompt.`,
            run: () => void action("backToPlan"),
          }
          if (value.phase === "unmanaged") return {
            label: creating() ? "Creating Plan…" : "New Plan",
            title: "Create a separate planning conversation for this project. This conversation is unchanged.",
            run: creating() ? undefined : () => void newPlan(session),
          }
          return { label: "Planning", title: `Implementation model: ${implementation}` }
        },
      }))
    })
  },
})
