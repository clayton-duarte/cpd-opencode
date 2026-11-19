# CPD for OpenCode

A minimal OpenCode plugin experiment for continuity, focused conversations and pragmatic task delivery.

## Approach

Reuse OpenCode's built-in capabilities first. Add only what real use shows is missing, preserving CPD's essence without rebuilding a harness or inheriting CPD v0's machinery.

Research and small experiments will determine the scope.

## Desktop UI surface experiment

This branch is a **visual vocabulary map**, not a task orchestration implementation. It contributes labels at supported OpenCode Desktop extension points so we can see where they live before choosing a product UI.

Keep these contributions as placeholders until a surface is assigned real functionality or explicitly removed.

Targets **OpenCode 2.3.0** and its experimental GUI plugin API. No server or TUI part, tools, model calls, transcript changes or composer writes are added.

### Build and load

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run dev
```

`dev` builds the single-file GUI bundle in watch mode; it does not start a web server.

To load locally, add the plugin directory to the `plugins` array in your **global** `opencode.json(c)`, preserving existing entries:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "/absolute/path/to/your/plugin-checkout" }]
}
```

Desktop must be using its own server. Config changes and local bundle rebuilds reload the GUI without an app restart. This affects every Desktop window. Disable the GUI in **Settings → Extensions → Plugins**, or remove this directory's entry from your config to remove the plugin entirely.

### Walk through the map

1. In an ordinary session, click **CPD · ComposerPill**, or search **CPD: Open UI surface map** in the command palette. `/cpd-surfaces` is also a GUI command, not a model prompt.
2. The **Panel** lists the API vocabulary and where to find each contribution. Drag its tab into a bottom pane to compare placement.
3. Look at the window bottom, session header and end of the side-panel tabs for **Slot** labels.
4. Open the session's project/location menu for its fourth **Slot** label.
5. Visit **Settings → CPD Surfaces**, General and Servers to see the settings page, sections and row contributions.
6. Inspect the side-panel **+**, Add server and server-row menus for **MenuItem** labels. They only open an explanatory dialog; they do not modify servers.
7. Hover the titlebar folder button to reveal **TitlebarItem**. The host provides an icon/tooltip rather than arbitrary titlebar text.
8. Use **Show Dialog** and **Show Toast** in the map. At the bottom of the map, the `cpd-surface` fenced specimen demonstrates **CodeBlock** and **CodeBlockAction**; hover/focus for its action tooltip.

These labels are intentionally diagnostic. They identify real contributions, not a mockup of locations. Conditional surfaces stay conditional: menus must be opened, session slots need a session, and composer pills are absent in native subagent sessions.

See [architecture and surface boundaries](docs/ui-surfaces.md).

### Verification limits

`check` validates against the pinned SDK types. `test` builds the shipped bundle and exercises eight mocked-host registration/action tests. These tests do **not** render Solid or establish real Desktop placement, focus, accessibility, hot reload or unload behavior; those require the walkthrough above.

The dependency audit currently reports moderate advisories through the upstream SDK's transitive dependency tree. No high/critical advisories remain in the locally resolved tree at the initial check. The GUI bundle externalizes host-provided modules, so local dependency audits do not certify Desktop's own runtime dependencies.
