import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { resolveProfile, validatePreferences, validateResolvedModels } from "../src/profiles.ts";
import type { AvailableModel, ModelRef, Preferences, Profile, Role } from "../src/profiles.ts";

const location = (...parts: string[]) => path.resolve(path.parse(process.cwd()).root, ...parts);
const ref = (id: string): ModelRef => ({ providerID: "configured-provider", id });
const defaults = (): Profile => ({
  plan: ref("user-plan"), build: ref("user-build"), quick: ref("user-quick"), deep: ref("user-deep"),
});
const preferences = (rules: Preferences["rules"] = []): Preferences => ({
  version: 1, defaults: defaults(), rules,
});
const rule = (
  id: string, kind: "folder" | "repo", directory: string, models: Partial<Profile>,
): Preferences["rules"][number] => ({ id, kind, path: directory, models });

test("uses user-supplied defaults and returns independent copies", () => {
  const input = preferences();
  const result = resolveProfile(input, location("projects", "app"));
  assert.deepEqual(result, defaults());
  result.plan.id = "changed";
  assert.deepEqual(input.defaults, defaults());
});

test("merges all matching folders shallow-to-deep then exact repo regardless of rule order", () => {
  const parent = location("projects");
  const child = location("projects", "team");
  const checkout = location("projects", "team", "app");
  const rules = [
    rule("repo", "repo", checkout, { plan: ref("repo") }),
    rule("deep", "folder", child, { build: ref("deep"), quick: ref("deep-quick") }),
    rule("shallow", "folder", parent, { plan: ref("shallow"), build: ref("shallow") }),
    rule("root", "folder", location(), { deep: ref("root") }),
  ];
  const expected = {
    plan: ref("repo"), build: ref("deep"), quick: ref("deep-quick"), deep: ref("root"),
  };
  assert.deepEqual(resolveProfile(preferences(rules), checkout), expected);
  assert.deepEqual(resolveProfile(preferences([...rules].reverse()), checkout), expected);
});

test("folder matching is component-aware and repo matching is exact", () => {
  const input = preferences([
    rule("folder", "folder", location("projects", "app"), { plan: ref("folder") }),
    rule("repo", "repo", location("projects", "app"), { build: ref("repo") }),
  ]);
  assert.deepEqual(resolveProfile(input, location("projects", "apple")), defaults());
  const nested = resolveProfile(input, location("projects", "app", "nested"));
  assert.deepEqual(nested.plan, ref("folder"));
  assert.deepEqual(nested.build, defaults().build);
  assert.deepEqual(resolveProfile(input, location("other", "projects", "app")), defaults());
});

test("external worktree uses caller-supplied canonical checkout, not inferred basename", () => {
  const checkout = location("projects", "app");
  const externalWorktree = location("external", "app-branch");
  const input = preferences([rule("repo", "repo", checkout, { plan: ref("canonical") })]);
  assert.deepEqual(resolveProfile(input, checkout).plan, ref("canonical"));
  // The pure resolver cannot infer a checkout from a worktree: adapters must supply it.
  assert.deepEqual(resolveProfile(input, externalWorktree), defaults());
});

test("normalizes traversal, repeated and trailing separators before matching", () => {
  const directory = location("projects", "team");
  const input = preferences([
    rule("folder", "folder", `${directory}${path.sep}..${path.sep}team${path.sep}${path.sep}`,
      { plan: ref("normalized") }),
  ]);
  const validated = validatePreferences(input);
  assert.equal(validated.rules[0].path, directory);
  assert.notEqual(validated, input);
  assert.deepEqual(resolveProfile(input, `${directory}${path.sep}child${path.sep}..`).plan,
    ref("normalized"));
  assert.deepEqual(resolveProfile(input, `${directory}${path.sep}..${path.sep}outside`), defaults());
});

test("role overrides replace entire model refs without inheriting provider or variant", () => {
  const input = preferences([rule("folder", "folder", location(), { plan: ref("new") })]);
  input.defaults.plan = { providerID: "other", id: "original", variant: "high" };
  assert.deepEqual(resolveProfile(input, location("app")).plan, ref("new"));
});

test("mutating resolved overrides cannot mutate input folder or repo rules", () => {
  const checkout = location("projects", "app");
  const input = preferences([
    rule("folder", "folder", location("projects"), { quick: ref("folder-quick") }),
    rule("repo", "repo", checkout, { plan: { ...ref("repo-plan"), variant: "high" } }),
  ]);
  const original = structuredClone(input);
  const resolved = resolveProfile(input, checkout);
  resolved.quick.id = "changed";
  resolved.quick.providerID = "changed-provider";
  resolved.plan.variant = "changed-variant";
  assert.deepEqual(input, original);
});

test("rejects duplicate IDs and normalized kind/path pairs", () => {
  assert.throws(() => validatePreferences(preferences([
    rule("same", "folder", location("one"), {}),
    rule("same", "repo", location("two"), {}),
  ])), /Duplicate rule id/);
  for (const kind of ["repo", "folder"] as const) {
    assert.throws(() => validatePreferences(preferences([
      rule("one", kind, location("one"), {}),
      rule("two", kind, `${location("one")}${path.sep}child${path.sep}..${path.sep}`, {}),
    ])), /Duplicate .* rule path/);
  }
  assert.doesNotThrow(() => validatePreferences(preferences([
    rule("folder", "folder", location("one"), {}),
    rule("repo", "repo", location("one"), {}),
  ])));
});

test("rejects malformed settings, unknown fields and missing roles", () => {
  const invalid: unknown[] = [
    null, [], "settings", {}, { ...preferences(), version: 2 },
    { ...preferences(), rules: null }, { ...preferences(), apiKey: "not-allowed" },
    { ...preferences(), rules: Array(1) },
    { ...preferences(), defaults: { ...defaults(), plan: null } },
    { ...preferences(), defaults: { ...defaults(), plan: { ...ref("model"), apiKey: "secret" } } },
    { ...preferences(), defaults: { plan: ref("only-one") } },
    { ...preferences(), defaults: { ...defaults(), extra: ref("unknown") } },
    preferences([rule("id", "folder", "relative/path", {})]),
    preferences([rule("id", "folder", "~/projects", {})]),
    preferences([rule("id", "folder", `${location("projects")}\0bad`, {})]),
    preferences([rule(" ", "folder", location(), {})]),
    { ...preferences(), rules: [{ ...rule("id", "folder", location(), {}), kind: "glob" }] },
    { ...preferences(), rules: [{ ...rule("id", "folder", location(), {}), models: null }] },
    preferences([rule("id", "folder", location(), { plan: { providerID: "p" } as ModelRef })]),
    { ...preferences(), rules: [{ ...rule("id", "folder", location(), {}), token: "secret" }] },
  ];
  for (const value of invalid) assert.throws(() => validatePreferences(value));
  for (const field of ["providerID", "id", "variant"]) {
    for (const value of ["", "  ", "\0", 3, null, undefined]) {
      assert.throws(() => validatePreferences({
        ...preferences(), defaults: { ...defaults(), plan: { ...ref("model"), [field]: value } },
      }));
    }
  }
  assert.throws(() => validatePreferences(new Date()));
  assert.throws(() => resolveProfile(preferences(), "relative"), /must be absolute/);
  assert.throws(() => resolveProfile(preferences(), ""), /nonempty/);
});

test("POSIX path normalization preserves literal trailing backslash components", () => {
  if (path.sep !== "/") return;
  const directory = `${location("projects")}\\`;
  const input = preferences([
    rule("literal", "folder", directory, { plan: ref("backslash") }),
  ]);
  assert.equal(validatePreferences(input).rules[0].path, directory);
  assert.deepEqual(resolveProfile(input, location("projects")), defaults());
  assert.deepEqual(resolveProfile(input, directory).plan, ref("backslash"));
});

const inventory = (): AvailableModel[] => Object.values(defaults()).map((model) => ({ ...model }));

test("accepts only exact provider/model identities and explicitly supported variants", () => {
  assert.doesNotThrow(() => validateResolvedModels(defaults(), inventory()));
  const selected = defaults();
  selected.plan.variant = "high";
  assert.throws(() => validateResolvedModels(selected, inventory()), /Unavailable model for plan/);
  const available = inventory();
  available[0].variants = ["high"];
  assert.doesNotThrow(() => validateResolvedModels(selected, available));
  available[0].variants = ["High"];
  assert.throws(() => validateResolvedModels(selected, available), /Unavailable/);
});

test("accepts mixed-provider profiles including shared model IDs", () => {
  const selected: Profile = {
    plan: { providerID: "provider-a", id: "shared-model", variant: "high" },
    build: { providerID: "provider-b", id: "shared-model", variant: "low" },
    quick: { providerID: "provider-b", id: "quick-model" },
    deep: { providerID: "provider-c", id: "deep-model" },
  };
  const available: AvailableModel[] = [
    { providerID: "provider-b", id: "shared-model", variants: ["low"] },
    { providerID: "provider-a", id: "shared-model", variants: ["high"] },
    { providerID: "provider-c", id: "deep-model" },
    { providerID: "provider-b", id: "quick-model" },
  ];
  assert.doesNotThrow(() => validateResolvedModels(selected, available));
});

test("rejects case mismatches in provider and model IDs", () => {
  for (const field of ["providerID", "id"] as const) {
    const selected = defaults();
    selected.plan[field] = selected.plan[field].toUpperCase();
    assert.throws(() => validateResolvedModels(selected, inventory()), /Unavailable model for plan/);
  }
});

test("rejects unknown variants for build, quick and deep", () => {
  for (const role of ["build", "quick", "deep"] as const) {
    const selected = defaults();
    selected[role].variant = "unknown";
    const available = inventory().map((entry) => ({ ...entry, variants: ["high"] }));
    assert.throws(() => validateResolvedModels(selected, available),
      new RegExp(`Unavailable model for ${role}`));
  }
});

test("fails closed for empty inventory, unavailable roles and provider boundary mismatches", () => {
  assert.throws(() => validateResolvedModels(defaults(), []), /nonempty/);
  for (const role of ["plan", "build", "quick", "deep"] as Role[]) {
    const selected = defaults();
    selected[role] = { ...selected[role], providerID: "different-provider" };
    assert.throws(() => validateResolvedModels(selected, inventory()), new RegExp(`for ${role}`));
    selected[role] = ref("missing");
    assert.throws(() => validateResolvedModels(selected, inventory()), new RegExp(`for ${role}`));
  }
});

test("rejects malformed inventories and profiles instead of skipping validation", () => {
  for (const invalid of [
    null, {}, [null], [{ providerID: "", id: "model" }],
    [{ providerID: "p", id: "m", variants: "high" }],
    [{ providerID: "p", id: "m", variants: [""] }],
  ]) {
    assert.throws(() => validateResolvedModels(defaults(), invalid as readonly AvailableModel[]));
  }
  assert.throws(() => validateResolvedModels({} as Profile, inventory()));
});
