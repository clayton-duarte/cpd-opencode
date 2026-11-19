import { For } from "solid-js"
import {
  CodeBlock, CodeBlockAction, Command, ComposerPill, MenuItem,
  Panel, Plugin, SettingsPage, Slot, TitlebarItem,
} from "@opencode/plugin/gui"
import { menus, slots, surfaces } from "./surfaces"

export default Plugin.define({
  setup(ctx) {
    const ui = ctx.ui
    const tab = { id: "surfaces", title: "Panel: CPD Surface map", closable: "compact" as const, fallback: true }
    const key = `${ctx.id}:surfaces`
    const open = () => {
      const session = ctx.sessions.current()
      if (session) ctx.layout.open(key, session)
    }
    const dialog = () => {
      ctx.dialogs.open((handle) => (
        <ui.Dialog title="Dialog — CPD surface experiment" footer={<ui.Button onClick={handle.close}>Close</ui.Button>}>
          <p>This is plugin-owned content inside the host's Dialog frame.</p>
          <p>No session prompt, model request or tool execution is started.</p>
        </ui.Dialog>
      ))
    }
    const toast = () => {
      ctx.toast.show({ title: "Toast", description: "CPD surface experiment — temporary host notification." })
    }
    const label = (name: string) => (
      <span style={{
        display: "inline-block", padding: "2px 6px", margin: "2px",
        border: "1px dashed currentColor", "border-radius": "4px", "font-size": "11px",
        "line-height": "1.4", "overflow-wrap": "anywhere",
      }}>CPD · {name}</span>
    )
    const Map = () => (
      <section aria-label="CPD UI surface map" style={{ padding: "16px", overflow: "auto", height: "100%" }}>
        <h2>Panel — CPD UI surface map</h2>
        <p>Desktop GUI experiment · SDK 2.3.0 · experimental API</p>
        <p>Labels mark real contributions, not mock positions. Some appear only when their menu or panel is open.</p>
        <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap", margin: "12px 0" }}>
          <ui.Button onClick={dialog}>Show Dialog</ui.Button>
          <ui.Button onClick={toast}>Show Toast</ui.Button>
          <ui.Button onClick={() => ctx.layout.settings("cpd-surfaces")}>Open SettingsPage</ui.Button>
        </div>
        <For each={surfaces}>{(surface) => (
          <article style={{ "border-bottom": "1px solid currentColor", padding: "10px 0" }}>
            <h3><code>{surface.name}</code></h3>
            <p>{surface.where}</p>
            <p style={{ opacity: 0.7 }}>{surface.ownership}</p>
          </article>
        )}</For>
        <h3>Live CodeBlock / CodeBlockAction specimen</h3>
        <ui.Markdown text={'```cpd-surface\nThis is a local specimen, not a transcript message.\n```'} />
        <p>No global CSS, transcript edits, composer writes, model calls or server tools are added.</p>
      </section>
    )

    ctx.add(Panel, {
      id: "surfaces", region: "side", width: 420,
      list: (input) => input.open.includes("surfaces") ? [tab] : [],
      render: () => <Map />,
    })
    ctx.add(Command, (): Command => ({
      id: "surfaces", title: "CPD: Open UI surface map",
      description: "Command — open the labeled Panel",
      slash: { name: "cpd-surfaces" }, featured: true,
      enabled: !!ctx.sessions.current(), run: open,
    }))
    for (const at of slots) {
      if (at === "session.location.menu") {
        ctx.add(Slot, {
          at, render: () => <ui.MenuItem label={`CPD · Slot: ${at}`} onSelect={dialog} />,
        })
      } else {
        ctx.add(Slot, { at, render: () => label(`Slot: ${at}`) })
      }
    }
    ctx.add(TitlebarItem, {
      id: "surfaces", label: "TitlebarItem — CPD Surfaces", icon: "folder", run: dialog,
    })
    ctx.add(ComposerPill, {
      id: "surfaces", show: () => ({ label: "CPD · ComposerPill", run: open }),
    })
    for (const menu of menus) {
      if (menu === "session.panel") {
        ctx.add(MenuItem, (): MenuItem => ({
          menu, id: "surfaces", title: `CPD · MenuItem: ${menu}`,
          opened: !!ctx.sessions.current() && ctx.layout.state(key, ctx.sessions.current()!) !== "closed",
          run: open,
        }))
      } else {
        ctx.add(MenuItem, { menu, id: "surfaces", title: `CPD · MenuItem: ${menu}`, run: dialog })
      }
    }

    ctx.add(SettingsPage, {
      id: "cpd-surfaces", title: "CPD Surfaces", icon: "folder",
      render: () => (
        <ui.SettingsLayout title="SettingsPage — CPD Surfaces" description="Plugin-owned settings page; no settings are changed.">
          <ui.SettingsSection title="SettingsSection">
            <ui.SettingsRow id="surface-map" title="SettingsRow" description="Host settings components inside a plugin-owned page.">
              <ui.Button onClick={dialog}>Show Dialog</ui.Button>
            </ui.SettingsRow>
          </ui.SettingsSection>
        </ui.SettingsLayout>
      ),
    })
    for (const page of ["general", "servers"] as const) {
      ctx.add(SettingsPage, {
        id: `cpd-${page}`, page, title: "CPD Surfaces",
        render: () => (
          <ui.SettingsSection title={`SettingsPage: ${page} section — CPD Surfaces`}>
            <ui.SettingsRow id={`cpd-${page}-label`} title="SettingsRow" description="A contributed section, not a replacement host page." />
          </ui.SettingsSection>
        ),
      })
    }
    ctx.add(SettingsPage, {
      id: "cpd-general-rows", page: "general", section: "general", title: "CPD Surfaces",
      render: () => <ui.SettingsRow id="cpd-general-row-label" title="SettingsPage: general rows — CPD" description="A row contributed inside the host's General section." />,
    })
    ctx.add(CodeBlock, {
      languages: ["cpd-surface"],
      render: () => <div style={{ padding: "16px" }}>{label("CodeBlock")}<p>Custom renderer for the cpd-surface language only.</p></div>,
    })
    ctx.add(CodeBlockAction, {
      id: "surfaces", languages: ["cpd-surface"], icon: "folder",
      title: "CodeBlockAction — CPD surface experiment", run: dialog,
    })
  },
})
