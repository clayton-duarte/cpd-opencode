# CPD for OpenCode

A minimal OpenCode plugin experiment for continuity, focused conversations and pragmatic task delivery.

## Approach

Reuse OpenCode's built-in capabilities first. Add only what real use shows is missing, preserving CPD's essence without rebuilding a harness or inheriting CPD v0's machinery.

## Status

The first implementation is **Plan & Build**, package/plugin ID `cpd-plan-build`.
It is under development, not a deployed or Desktop-verified release. It does not
replace UI Surface Map, whose existing plugin identity is `cpd-opencode`.

Plan and Build are primary agents with separate machine-local model choices. Quick
and Deep are generic read-only helpers; the primary chooses whether to delegate
and gives each helper its assignment. Scouting, research and review are tasks,
not extra agent roles.

See [the implementation plan](docs/plan-build.md) for scope, tracking and rollout
gates.

## Development

Requires Node 22.19+ (CI uses Node 24). The project uses npm's default peer
dependency resolution, regardless of machine-global npm settings.

```sh
npm ci --ignore-scripts
npm test
npm run check
npm run build
```

The official GUI build preset produces `dist/gui-experimental.cjs`. Both the
server and GUI use the pinned OpenCode plugin SDK. Changes to experimental host
APIs require compatibility testing against the installed Desktop release.
