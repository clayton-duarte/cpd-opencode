# Plan & Build implementation

## Workflow

Choose four provider/model combinations in **Settings → Plan & Build**: Plan,
Build, Quick helper and Deep helper. Start a planning conversation, revise the
plan as needed, then click **Implement** to select Build and its model and submit
the approved plan in the same conversation. **Back to Plan** changes agent and
model without sending a prompt or undoing edits. When Build is busy, that action
must explicitly say it stops execution.

Model selection uses the native searchable dialog, grouped by provider, with one
entry per model. Effort has a separate native Select control. **Provider default**
is the initial effort choice and saves no `variant` override. Explicit saved
efforts are preserved; choosing a different model resets effort to its provider
default. During planning, the composer shows `Cpd-Plan`; there is no inert
Planning action pill. Type and send the task to begin; Implement appears only
after a successfully completed, explicitly ready plan.

Helpers start in child conversations and report to the primary. They are
read-only, including shell restrictions, and cannot recursively delegate. Their
model choices never change the parent conversation's model.

## Machine-local model choices

The user's 2026-11-30 decision replaces earlier folder/repository routing:
Mac Pro is work-only and uses its selected Bifrost models. Other machines are
personal-only and use their locally selected available models. Folder layout
(`~/work`, `~/personal`, or a shared `~/projects`) has no effect on selection.

All four roles use the preferences on the OpenCode server machine/user account.
The Desktop Settings page is an editor, not a separate client-side profile.
Clients connected to the same remote server share its choices. Plugin settings
are not synced between machines, and provider credentials remain in OpenCode.
There is no automatic provider choice or cross-provider fallback.

Settings shows tabs from OpenCode's existing server connections; it does not
discover SSH hosts or create connections. Each tab reads only that server's model
inventory and preferences. Switching asks before discarding unsaved edits, and is
blocked while saving. Offline servers or a missing backend plugin produce an
explicit error, never a fallback to the local server. Install the shared plugin
on each target server before configuring it. Real Desktop/SSH interaction remains
an acceptance check, not an outcome established by unit tests.

Existing version-1 `rules` data is preserved on read/write for compatibility but
is no longer applied; the routing controls are removed from Settings. Existing
four-role choices and explicit efforts remain unchanged. Canonical project paths
still identify workflow locations, not model profiles.

## Supported API boundaries

- The initial API investigation found no public native Home/draft hook that
  guarantees agent and model selection before its first prompt. Implement a
  plugin-owned **New Plan** action that creates a session with explicit agent and
  model. Treat transparent interception of native New Conversation as unproven.
- Plan readiness needs an explicit signal tied to the active planning turn;
  being idle may mean the agent asked a question or failed.
- Agent and model switches are separate server operations, not a transaction.
  Validate before switching, serialize handoffs, and never submit an
  implementation prompt after a failed selection.
- Use the target session's server and location for RPC. A plugin instance's
  location is not the location of every session it can inspect.
- Helper launch routing sets an explicit model through the native subagent
  input. The experimental request-time model override is restricted to one provider.

These are implementation constraints, not permission to change upstream.

## Development implementation

The plugin owns `cpd-plan`, `cpd-build`, `cpd-quick` and `cpd-deep`. Its primary
agents preserve the built-in agents' configured prompts and permissions, adding
workflow guidance at request assembly rather than replacing the provider prompt.
Native conversations remain unmanaged unless explicitly started through the
plugin; saving preferences never automatically switches them.

Settings are server-owned at
`$XDG_CONFIG_HOME/cpd-plan-build/preferences.json` (default
`~/.config/cpd-plan-build/preferences.json`). Atomic writes let project instances
read one settings file on that server. Each remote server has its own settings.
Workflow recovery uses plugin storage; recovered ready signals are revoked and
uncertain implementation admissions are never replayed.

To support cross-provider model choices without modifying the parent, a tool
hook routes native `subagent` launches targeting `cpd-quick` or `cpd-deep` to the
current machine-selected model. OpenCode still owns permission checks,
session-rule inheritance, background execution and completion reports. Follow-up
calls retain the child's stored model, including after preferences change.
Helpers currently have only `read`, `glob` and `grep`, not shell or web tools;
configured sensitive-read restrictions remain in force.

The settings editor works on the global Settings route using the Desktop server
when no conversation is mounted. When opened with a conversation context it pins
that server/location for the edit, while reading the current client after
reconnect. The New Plan command and composer action create a separate planning
conversation in the current project; they leave the existing conversation alone.
Cross-location workflow RPC is rejected; use the target conversation's server and
location. These behaviors still need real Desktop interaction checks.

## Delivery

| Task | Issue |
| --- | --- |
| Validated profiles, model checks and package foundation | [#3](https://github.com/clayton-duarte/cpd-opencode/issues/3) |
| Session workflow and helpers | [#1](https://github.com/clayton-duarte/cpd-opencode/issues/1) |
| Desktop settings and controls | [#2](https://github.com/clayton-duarte/cpd-opencode/issues/2) |
| Installed end-to-end checks and rollout | [#4](https://github.com/clayton-duarte/cpd-opencode/issues/4) |
| Pinned source integration | [opencode-config #19](https://github.com/clayton-duarte/opencode-config/issues/19) |
| Provisioning, build and recovery | [dotfiles #212](https://github.com/clayton-duarte/dotfiles/issues/212) |

Implementation source stays in this repository. The proposed integration is a
pinned Git submodule at `opencode-config/packages/plan-build`, with dotfiles
responsible for safe source initialization, isolated locked builds and active
registration checks. Commit pins only when the source is reachable remotely.
Keep live checkouts and unrelated local work intact; develop in worktrees.

## Release gates

Unit tests and a successful GUI build are not proof of a working Desktop
workflow. Before live enablement, verify:

1. Explicit new planning session uses its resolved model before the first call.
2. Plan → Build → Plan → Build retains context and edits; Back submits no prompt.
3. Clarification and failed turns never enable Implement as a completed plan.
4. Duplicate clicks and failed switches cannot enqueue duplicate or wrong-model
   implementation turns; stopping Build completes before returning to Plan.
5. All roles use the server machine's saved choices regardless of project path;
   separate machines keep independent settings and unavailable models never fall back.
6. Helpers cannot edit, run arbitrary shell, or launch more helpers.
7. Settings persist and synchronize across project locations without mutating
   running conversations.
8. Fresh installation, routine sync and deleted-bundle repair converge, preserving
   locally modified source and the last working bundle on failure.

Record the actual tested Desktop/server version and live results in #4. The
initial dependency audit reports 24 moderate transitive advisories in the pinned
SDK dependency tree, with no high/critical advisories; evaluate before rollout
rather than upgrading unrelated dependencies blindly.

Observed development machine on 2026-11-30: Desktop app metadata reports 2.4.3,
while the CLI on PATH reports 2.3.0. These version queries are not a plugin smoke
test, and do not establish the version of the server serving a particular
conversation. The SDK is pinned to 2.4.0 pending installed compatibility checks.
