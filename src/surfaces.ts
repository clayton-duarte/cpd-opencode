// API names, not invented UI vocabulary. Shared by the map and its live labels.
export const slots = [
  "window.bottom",
  "session.header",
  "session.location.menu",
  "session.panel.end",
] as const

export const menus = ["session.panel", "server.add", "server.row"] as const

export const surfaces = [
  ...slots.map((name) => ({
    name: `Slot: ${name}`,
    where: {
      "window.bottom": "Bottom of every app window, above toasts.",
      "session.header": "Title row of a session timeline.",
      "session.location.menu": "Open the session's project/location menu.",
      "session.panel.end": "Trailing end of the side-panel tab strip; open the side region.",
    }[name],
    ownership: "Plugin content inside a host-owned slot.",
  })),
  { name: "Panel", where: "Open CPD Surface map in the side region; drag its tab to the bottom pane.", ownership: "Plugin owns tab content, not the region layout." },
  { name: "SettingsPage", where: "Settings → CPD Surfaces.", ownership: "Plugin owns page content." },
  { name: "SettingsPage: general section", where: "Settings → General → CPD Surfaces.", ownership: "Plugin section inside a host page." },
  { name: "SettingsPage: general rows", where: "Settings → General → General section.", ownership: "Plugin rows inside a host section." },
  { name: "SettingsPage: servers section", where: "Settings → Servers → CPD Surfaces.", ownership: "Plugin section inside a host page." },
  ...menus.map((name) => ({
    name: `MenuItem: ${name}`,
    where: {
      "session.panel": "Side-panel + menu or New tab launcher.",
      "server.add": "Add server menu.",
      "server.row": "A server's row menu in Settings.",
    }[name],
    ownership: "Plugin contributes one action, not the whole menu.",
  })),
  { name: "Command", where: "Command palette → search CPD; also /cpd-surfaces.", ownership: "Plugin action in host palette, shortcuts and slash menu." },
  { name: "TitlebarItem", where: "Window titlebar or tabs footer; hover for API name.", ownership: "Host pill button; label appears on hover." },
  { name: "ComposerPill", where: "Row above an ordinary session's composer; absent for subagents.", ownership: "Host pill, not composer replacement." },
  { name: "Dialog", where: "Click Show Dialog in this map.", ownership: "Plugin content in host modal frame." },
  { name: "Toast", where: "Click Show Toast in this map.", ownership: "Temporary host notification." },
  { name: "CodeBlock", where: "The cpd-surface fenced block in this panel.", ownership: "Only the opt-in cpd-surface language is replaced." },
  { name: "CodeBlockAction", where: "Hover or keyboard-focus that code block; hover its extra icon.", ownership: "Plugin action beside Copy; never executes code." },
] as const
