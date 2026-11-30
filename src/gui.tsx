import { Command, ComposerPill, Plugin, SettingsPage, createKeyed } from "@opencode/plugin/gui"
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import type { ModelRef, Role } from "./profiles"
import { PlanBuild, type Settings as ServerSettings, type WorkflowState } from "./rpc"
import {
  createSettingsEditor, effortOptions, errorMessage, initialSettingsServer, modelKey, modelLabel, modelOptions, recoveryAction, roleNames, roles, selectEffort, selectModel, settingsConnection, workflowAction, workflowWarning,
  type Draft, type SettingsEditorState,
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
      // Selection is initialized once; later navigation must not redirect a draft.
      const [state, setState] = createSignal<SettingsEditorState>()
      const editor = createSettingsEditor(ctx.servers, initialSettingsServer(ctx.servers, ctx.sessions.current()), {
        // No conversation location: use the selected server's default RPC location.
        read: async (client) => await client.rpc(PlanBuild).getSettings({}) as ServerSettings,
        write: async (client, preferences) => await client.rpc(PlanBuild).saveSettings({ preferences }) as ServerSettings,
      }, setState)
      setState(editor.state)
      onCleanup(editor.dispose)
      const serverID = () => state()!.serverID
      const tabPrefix = `plan-build-${crypto.randomUUID()}`
      const tabID = (id: string | undefined) => `${tabPrefix}-${encodeURIComponent(id ?? "")}`
      const connection = () => settingsConnection(ctx.servers, serverID())
      const serverIDs = () => {
        const ids = [...ctx.servers.list()]
        const selected = serverID()
        if (selected && !ids.includes(selected)) ids.push(selected)
        return ids
      }
      const serverLabel = (id: string) => {
        const server = ctx.servers.get(id)
        return server
          ? `${server.builtin ? "This Mac" : server.name}${server.connected ? "" : " — offline"}`
          : `${id} — no longer configured`
      }
      const draft = () => state()!.draft
      const inventory = () => state()!.inventory
      const [pickerError, setError] = createSignal("")
      const error = () => pickerError() || state()!.error
      const saving = () => state()!.saving
      const loading = () => state()!.loading
      const saved = () => state()!.saved
      const switching = () => state()!.switching
      const [pickingModel, setPickingModel] = createSignal(false)
      const dirty = () => !!draft() && JSON.stringify(draft()) !== state()!.baseline
      const missingDefaults = () => roles.filter((role) => !draft()?.defaults[role])
      const edit = (update: (value: Draft) => Draft) => {
        editor.edit(update)
        setError("")
      }
      const load = async () => {
        setError("")
        await editor.load()
      }
      void load()
      const switchServer = async (id: string) => {
        if (pickingModel()) return
        setError("")
        await editor.select(id, async (name) => await ctx.dialogs.confirm({
            title: "Discard unsaved changes?",
            description: `Unsaved model choices for ${name} will be discarded. They will not be copied to the selected server.`,
            confirm: "Discard and switch server", cancel: "Keep editing", danger: true,
        }))
      }
      const save = async () => {
        setError("")
        await editor.save()
      }
      function ModelSelect(props: { label: string; value?: ModelRef; change(value?: ModelRef): void }) {
        const options = () => modelOptions(inventory(), props.value)
        const [picking, setPicking] = createSignal(false)
        const effort = () => effortOptions(inventory(), props.value)
        const selected = () => options().find((option) => option.value === modelKey(props.value))
        const pick = async () => {
          if (saving() || loading() || switching() || pickingModel()) return
          setPicking(true)
          setPickingModel(true)
          try {
            const choices = options().filter((option) => !option.unavailable).map(({ title, description, group, value }) => ({
              title, description, group, value,
            }))
            const value = await ctx.dialogs.select({
              title: `${props.label} — model`,
              placeholder: "Search models or providers",
              options: choices,
              current: modelKey(props.value),
            })
            if (value === undefined) return // Dismissal does not clear the saved model.
            props.change(selectModel(props.value, options().find((option) => option.value === value)?.ref))
          } catch (error) {
            setError(errorMessage(error))
          } finally {
            setPicking(false)
            setPickingModel(false)
          }
        }
        return (
          <div style={{ display: "flex", gap: "16px", "align-items": "center", "flex-wrap": "wrap", "justify-content": "flex-end" }}>
            <div style={{ width: "240px", "max-width": "100%", display: "flex", "justify-content": "flex-end" }}>
              <ui.Button disabled={saving() || loading() || switching()} busy={picking()} onClick={() => void pick()}>
                {selected()?.title ?? "Choose a model…"}
              </ui.Button>
            </div>
            <div style={{ display: "flex", gap: "8px", "align-items": "center", width: "172px" }}>
              <span>Effort</span>
              <ui.Select label={`${props.label} effort`} options={effort()}
                value={props.value ? props.value.variant ?? "" : undefined}
                placeholder="Provider default"
                disabled={!props.value || saving() || loading() || pickingModel() || switching()}
                invalid={effort().some((option) => option.value === props.value?.variant && option.unavailable)}
                onChange={(value) => props.change(selectEffort(props.value, value))} />
            </div>
          </div>
        )
      }
      const updateDefault = (role: Role, model?: ModelRef) => edit((value) => ({
        ...value, defaults: { ...value.defaults, [role]: model },
      }))
      return (
        <ui.SettingsLayout title="Plan & Build"
          description="Choose models for each server. Settings and credentials stay on that server."
          actions={<ui.Button disabled={!dirty() || missingDefaults().length > 0 || saving() || loading() || switching() || pickingModel() || !connection().connected} onClick={() => void save()}>
            {saving() ? "Saving…" : "Save"}
          </ui.Button>}>
              <div id="server" role="tablist" aria-label="Server to configure"
                style={{ display: "flex", gap: "4px", "flex-wrap": "wrap", "padding-bottom": "12px", "margin-bottom": "20px", "border-bottom": "1px solid var(--border-weak-base, #ffffff18)" }}
                onKeyDown={(event) => {
                  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'))
                  const index = tabs.indexOf(document.activeElement as HTMLButtonElement)
                  const key = event.key
                  if (!tabs.length || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return
                  event.preventDefault()
                  const next = key === "Home" ? 0 : key === "End" ? tabs.length - 1
                    : (index + (key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
                  tabs[next]?.focus() // Manual activation: Enter/Space asks before discarding a draft.
                }}>
                <For each={serverIDs()}>{(id) =>
                  <button type="button" role="tab" id={tabID(id)}
                    aria-selected={serverID() === id} aria-controls={`${tabPrefix}-panel`}
                    tabIndex={serverID() === id || (!serverID() && serverIDs()[0] === id) ? 0 : -1}
                    disabled={saving() || switching() || pickingModel()}
                    style={{
                      padding: "8px 16px", "border-radius": "6px",
                      cursor: saving() || switching() || pickingModel() ? "default" : "pointer",
                      opacity: saving() || switching() || pickingModel() ? "0.5" : "1",
                      border: "1px solid transparent",
                      background: serverID() === id ? "var(--surface-raised-base, #ffffff12)" : "transparent", color: "inherit",
                      "font-weight": serverID() === id ? "600" : "400",
                    }}
                    onClick={() => void switchServer(id)}>{serverLabel(id)}</button>
                }</For>
              </div>
          <div role="tabpanel" id={`${tabPrefix}-panel`} aria-labelledby={serverID() ? tabID(serverID()) : undefined}>
            <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "16px", "flex-wrap": "wrap", "margin-bottom": "16px" }}>
              <div>
                <h3 style={{ margin: "0 0 4px", "font-size": "14px", "font-weight": "600" }}>Role models</h3>
                <p style={{ margin: "0", "font-size": "12px", opacity: "0.65" }}>{connection().name} · Applies to every project on this server</p>
              </div>
              <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
                <Show when={dirty()}>
                  <ui.Button disabled={saving() || loading() || switching() || pickingModel()} onClick={() => void load()}>Discard changes</ui.Button>
                </Show>
                <ui.Button disabled={saving() || loading() || dirty() || switching() || pickingModel()} onClick={() => void load()}>
                  {loading() ? "Refreshing…" : "Refresh"}
                </ui.Button>
              </div>
            </div>
            <Show when={!connection().connected}>
              <p role="alert">{connection().name} is offline or no longer configured. Reconnect it in Settings &gt; Servers, then refresh. Unsaved choices stay with this server.</p>
            </Show>
            <Show when={loading() || dirty() || saved()}>
              <p role="status" style={{ "margin-bottom": "12px", "font-size": "12px", opacity: "0.75" }}>{loading() ? "Loading…" : dirty() ? "Unsaved changes" : "Saved"}</p>
            </Show>
            <Show when={error()}><p role="alert">{error()}</p></Show>
            <Show when={draft()}>
              <Show when={(draft()?.rules.length ?? 0) > 0}>
                <p role="status">Earlier project overrides are retained in storage for compatibility but are not applied. This machine's models are used for every project.</p>
              </Show>
              <Show when={missingDefaults().length > 0}>
                <p role="status">Choose all four defaults to enable Save. Missing: {missingDefaults().map((role) => roleNames[role]).join(", ")}.</p>
              </Show>
              <Show when={inventory().length === 0}>
                <p>No models available. Connect or enable a provider on this server, then refresh.</p>
              </Show>
              <ui.SettingsSection>
                <For each={roles}>{(role) =>
                  <ui.SettingsRow id={`default-${role}`} title={roleNames[role]}>
                    <ModelSelect label={`${roleNames[role]} default model`} value={draft()?.defaults[role]}
                      change={(model) => updateDefault(role, model)} />
                  </ui.SettingsRow>
                }</For>
              </ui.SettingsSection>
              <p style={{ "margin-top": "12px", "font-size": "12px", "line-height": "1.6", opacity: "0.65" }}>
                Provider default uses the model's configured effort. Unavailable models are never substituted.
              </p>
            </Show>
          </div>
        </ui.SettingsLayout>
      )
    }
    ctx.add(SettingsPage, {
      id: "plan-build", title: "Plan & Build", icon: "settings-gear",
      entries: [
        { id: "server", title: "Server to configure", keywords: "remote home desktop machine" },
        ...roles.map((role) => ({ id: `default-${role}`, title: `${roleNames[role]} model`, keywords: "plan build defaults" })),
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
          const nextAction = workflowAction(value.phase)
          if (nextAction === "implement") return {
            label: `Implement — ${implementation}`, title: `Implement ready plan with ${implementation}`,
            run: value.busy ? undefined : () => void action("implement"),
          }
          if (nextAction === "backToPlan") return {
            label: value.busy ? "Stop build and return to Plan" : "Back to Plan",
            title: `Implementation: ${implementation}. Return to Plan without submitting a prompt.`,
            run: () => void action("backToPlan"),
          }
          if (nextAction === "newPlan") return {
            label: creating() ? "Creating Plan…" : "New Plan",
            title: "Create a separate planning conversation for this project. This conversation is unchanged.",
            run: creating() ? undefined : () => void newPlan(session),
          }
          return undefined
        },
      }))
    })
  },
})
