# OpenCode plugin architecture and UI surfaces

## Architecture

OpenCode V2 plugins can package four different parts. This experiment implements only the Desktop GUI part:

| Export | Runs in | Purpose |
| --- | --- | --- |
| `.` or `./server` | OpenCode server | Tools, hooks, transforms, agents and integrations. Not needed for this map. |
| `./tui` | Terminal client | OpenTUI routes, slots, panels and commands. Separate API from Desktop. |
| `./gui-experimental` | Desktop window (`setup`) and optionally Electron (`main`) | Solid UI contributions; this map uses window setup only. |
| `./rpc` | Shared contract | Typed communication with a server part. Not needed here. |

A GUI-only package takes its package name as its plugin ID. The host prefixes contribution IDs. Desktop requires a prebuilt, single-file CommonJS bundle; the official Vite preset compiles Solid and externalizes the host's shared SDK/Solid modules. Plugins are trusted code, not a sandbox.

The GUI API is explicitly experimental. This prototype pins `@opencode/plugin` to 2.3.0 to match the installed CLI; that alone does not establish the connected Desktop build's compatibility.

Sources: [package architecture](https://opencode.ai/docs/build/plugins), [GUI packaging and runtime](https://opencode.ai/docs/build/plugins/gui), [loading](https://opencode.ai/docs/plugins). Inspected 2026-11-18; these are rolling documents.

## Labeled Desktop surfaces

| API vocabulary | Where the label appears | Control boundary |
| --- | --- | --- |
| `Slot: window.bottom` | Full-width window bottom strip | Content inside a host slot. |
| `Slot: session.header` | Session timeline title row | Contribution, not replacement header. |
| `Slot: session.location.menu` | Open project/location menu | Native menu row, not arbitrary block markup. |
| `Slot: session.panel.end` | End of side-panel tab strip | Contribution, not replacement tab layout. |
| `Panel` / `PanelTab` | CPD Surface map side tab; draggable to bottom pane | Plugin owns contents; host owns region arrangement/focus. |
| `SettingsPage` | Settings → CPD Surfaces | Plugin-owned page content. |
| `SettingsPage` with `page` | General and Servers sections | Adds to a host page. |
| `SettingsPage` with `page` and `section` | General section's CPD row | Adds to a host section. |
| `MenuItem: session.panel` | Side-region + and New tab launcher | One action; never owns the menu. |
| `MenuItem: server.add` | Add server menu | Inert explanatory action, not server creation. |
| `MenuItem: server.row` | Server row's menu | Inert explanatory action, not server mutation. |
| `Command` | Command palette, slash menu and shortcut settings | Named action; no default keybind is captured. |
| `TitlebarItem` | Titlebar/tabs-footer folder icon tooltip | Host pill, not custom titlebar markup. |
| `ComposerPill` | Row above ordinary session composer | Session status/action, not composer replacement. |
| `Dialog` | Map's Show Dialog action | Plugin contents within host modal frame. |
| `Toast` | Map's Show Toast action | Temporary host notification. |
| `CodeBlock` | Local `cpd-surface` Markdown specimen in map | Own renderer for one opt-in language only. |
| `CodeBlockAction` | Specimen's extra icon beside Copy | Icon/tooltip action, not arbitrary toolbar markup. |

The shared catalog in `src/surfaces.ts` supplies the walkthrough text. `src/gui.tsx` registers contributions through the SDK, never DOM selectors or host-internal CSS.

Source: [GUI registries and host APIs](https://opencode.ai/docs/build/plugins/gui).

## What this map deliberately does not modify

- **Transcript, sidebar/navigation and native composer:** no supported whole-shell replacement is established by these contribution APIs. Reading/writing prompt state is possible but is not ownership of its renderer.
- **Native app menus and embedded web views:** the GUI's optional Electron `main` supports `MenubarItem` and `WebContentsView`. These involve a separate process/native integration and are not exercised by this window-only experiment.
- **Themes and styles:** the SDK can contribute themes/styles. A visual theme is not a new placement surface; global restyling would obscure this experiment's purpose.
- **Link handlers and server sources:** behavior/integration extension points, not additional visible regions that always render. No handlers or real server registrations are installed.
- **Hosted web client:** Desktop loading instructions do not establish arbitrary hosted-web bundle support.
- **TUI:** its slots include `app`, `home.footer`, `home.footer.status`, `prompt.footer`, `prompt.footer.status`, `prompt.footer.file`, `session.composer.top`, `sidebar.content`, `sidebar.footer` and `session.panel`. It also supports plugin routes and dialogs. These are a separate potential experiment, not synonyms for GUI slots.

Sources: [Desktop GUI](https://opencode.ai/docs/build/plugins/gui), [TUI architecture and slots](https://opencode.ai/docs/build/plugins/cli), [custom-client option](https://opencode.ai/docs/build/client).

## Verification checklist

Build/type checks and mocked-host tests cannot certify placement. In real Desktop, verify:

- Every labeled contribution loads without a plugin error.
- Opening/closing the map and dialog preserves drafts and does not start a response.
- All four slots, settings placements and menu entries can be found.
- Labels remain readable in narrow windows; native controls remain reachable.
- Keyboard focus, Escape, menu navigation and action tooltips work.
- Switching sessions retains correct host targeting; opening a native child does not invent a composer pill.
- Rebuilding reloads the GUI; disabling the plugin removes its contributions.

Do not mark this checklist complete from a successful build or plugin-list result.
