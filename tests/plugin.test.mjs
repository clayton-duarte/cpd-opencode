import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import vm from "node:vm"

const bundle = readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8")
const tokens = ["CodeBlock", "CodeBlockAction", "Command", "ComposerPill", "MenuItem", "Panel", "SettingsPage", "Slot", "TitlebarItem"]

// Exercise the shipped bundle against a minimal host contract. These tests
// deliberately do not claim to render Solid or validate Desktop placement.
function host(session = { id: "example" }) {
  const registrations = []
  const calls = []
  const sdk = Object.fromEntries(tokens.map((name) => [name, name]))
  sdk.Plugin = { define: (definition) => definition }
  const module = { exports: {} }
  vm.runInNewContext(bundle, {
    module, exports: module.exports,
    require(name) {
      if (name === "@opencode/plugin/gui") return sdk
      if (name === "solid-js/web") return { template: () => () => { throw new Error("Rendering is not mocked") } }
      if (name === "solid-js") return {}
      throw new Error(`Unexpected bundled dependency: ${name}`)
    },
  })
  const ctx = {
    id: "cpd-opencode", ui: {},
    sessions: { current: () => session },
    layout: {
      open: (...args) => calls.push(["open", ...args]),
      state: () => "closed",
    },
    dialogs: { open: () => calls.push(["dialog"]) },
    toast: { show: () => calls.push(["toast"]) },
    add: (token, item) => registrations.push({ token, item }),
  }
  const plugin = module.exports.default ?? module.exports
  plugin.setup(ctx)
  return {
    registrations, calls,
    entries: (token) => registrations.filter((item) => item.token === token).map(({ item }) => typeof item === "function" ? item() : item),
  }
}

test("GUI-only setup does not access execution, storage or composer APIs", () => {
  const state = host()
  assert.equal(state.registrations.length, 17)
  assert.deepEqual(state.calls, [])
})

test("all four documented slots contribute without replacing host UI", () => {
  assert.deepEqual(Array.from(host().entries("Slot"), (item) => item.at).sort(), [
    "session.header", "session.location.menu", "session.panel.end", "window.bottom",
  ])
})

test("panel opens explicitly and does not pin itself in every session", () => {
  const state = host()
  const panel = state.entries("Panel")[0]
  assert.equal(panel.region, "side")
  assert.equal(panel.list({ open: [] }).length, 0)
  assert.equal(panel.list({ open: ["surfaces"] })[0].title, "Panel: CPD Surface map")
  state.entries("Command")[0].run()
  assert.equal(state.calls[0][0], "open")
  assert.equal(state.calls[0][1], "cpd-opencode:surfaces")
})

test("no current session disables command and makes open a no-op", () => {
  const empty = host(null)
  assert.equal(empty.entries("Command")[0].enabled, false)
  empty.entries("Command")[0].run()
  assert.deepEqual(empty.calls, [])
  assert.equal(host().entries("Command")[0].enabled, true)
})

test("settings exercise page, sections and host-section rows", () => {
  const pages = host().entries("SettingsPage")
  assert.equal(pages.length, 4)
  assert.equal(pages.filter((page) => !page.page).length, 1)
  assert.equal(pages.filter((page) => page.section === "general").length, 1)
})

test("menu entries never add or change a server", () => {
  const state = host()
  const entries = state.entries("MenuItem")
  assert.deepEqual(Array.from(entries, (item) => item.menu), ["session.panel", "server.add", "server.row"])
  entries[1].run()
  entries[2].run("ignored-server")
  assert.equal(state.calls.filter(([name]) => name === "dialog").length, 2)
})

test("code extensions only claim the opt-in specimen language", () => {
  const state = host()
  for (const token of ["CodeBlock", "CodeBlockAction"]) {
    assert.deepEqual(Array.from(state.entries(token)[0].languages), ["cpd-surface"])
  }
  state.entries("CodeBlockAction")[0].run({ code: "rm something" })
  assert.equal(state.calls[0][0], "dialog")
})

test("titlebar and composer advertise exact vocabulary", () => {
  const state = host()
  assert.match(state.entries("TitlebarItem")[0].label, /TitlebarItem/)
  assert.match(state.entries("ComposerPill")[0].show({}).label, /ComposerPill/)
})
