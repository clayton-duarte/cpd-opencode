import * as path from "node:path";

export type Role = "plan" | "build" | "quick" | "deep";
export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}
export type Profile = Record<Role, ModelRef>;
export interface Preferences {
  version: 1;
  defaults: Profile;
  /** Legacy v1 data retained on read/write; runtime model choices are machine-local. */
  rules: Array<{
    id: string;
    kind: "folder" | "repo";
    path: string;
    models: Partial<Profile>;
  }>;
}

/** Inventory adapters must explicitly enumerate supported variants, if any. */
export interface AvailableModel {
  providerID: string;
  id: string;
  variants?: readonly string[];
}

const roles: readonly Role[] = ["plan", "build", "quick", "deep"];

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${label} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} has unknown field ${key}`);
  }
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw new Error(`${label} must be a nonempty string without NUL`);
  }
  return value;
}

function absolutePath(value: unknown, label: string): string {
  const input = identifier(value, label);
  if (!path.isAbsolute(input)) throw new Error(`${label} must be absolute`);
  let normalized = path.normalize(input);
  const root = path.parse(normalized).root;
  // normalize preserves trailing separators; they must not distinguish rules.
  while (normalized !== root && normalized.endsWith(path.sep)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function model(value: unknown, label: string): ModelRef {
  const input = object(value, label);
  keys(input, ["providerID", "id", "variant"], label);
  const result: ModelRef = {
    providerID: identifier(input.providerID, `${label}.providerID`),
    id: identifier(input.id, `${label}.id`),
  };
  if (Object.hasOwn(input, "variant")) {
    result.variant = identifier(input.variant, `${label}.variant`);
  }
  return result;
}

function profile(value: unknown, partial: true, label: string): Partial<Profile>;
function profile(value: unknown, partial: false, label: string): Profile;
function profile(value: unknown, partial: boolean, label: string): Partial<Profile> {
  const input = object(value, label);
  keys(input, roles, label);
  const result: Partial<Profile> = {};
  for (const role of roles) {
    if (!partial || Object.hasOwn(input, role)) {
      result[role] = model(input[role], `${label}.${role}`);
    }
  }
  return result;
}

/** Strict schema validation; returns an independent copy with normalized absolute paths. */
export function validatePreferences(input: unknown): Preferences {
  const value = object(input, "preferences");
  keys(value, ["version", "defaults", "rules"], "preferences");
  if (value.version !== 1) throw new Error("preferences.version must be 1");
  const defaults = profile(value.defaults, false, "preferences.defaults");
  if (!Array.isArray(value.rules)) throw new Error("preferences.rules must be an array");
  const ids = new Set<string>();
  const locations = new Set<string>();
  const rules = Array.from(value.rules, (entry: unknown, index: number): Preferences["rules"][number] => {
    const label = `preferences.rules[${index}]`;
    const rule = object(entry, label);
    keys(rule, ["id", "kind", "path", "models"], label);
    const id = identifier(rule.id, `${label}.id`);
    if (ids.has(id)) throw new Error(`Duplicate rule id: ${id}`);
    ids.add(id);
    const kind = rule.kind;
    if (kind !== "folder" && kind !== "repo") throw new Error(`${label}.kind must be folder or repo`);
    const location = absolutePath(rule.path, `${label}.path`);
    const key = JSON.stringify([kind, location]);
    if (locations.has(key)) throw new Error(`Duplicate ${kind} rule path: ${location}`);
    locations.add(key);
    return { id, kind, path: location, models: profile(rule.models, true, `${label}.models`) };
  });
  return { version: 1, defaults, rules };
}

function contains(folder: string, directory: string): boolean {
  const relative = path.relative(folder, directory);
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Legacy v1 resolver. The plugin runtime no longer uses path-based model routing.
 * The caller supplies the canonical checkout directory, NOT a worktree directory.
 * No filesystem, Git, symlink or credential lookup occurs here.
 * Whole ModelRefs replace per role; provider/model/variant fields never cross-merge.
 */
export function resolveProfile(preferences: Preferences, canonicalDirectory: string): Profile {
  const validated = validatePreferences(preferences);
  const directory = absolutePath(canonicalDirectory, "canonicalDirectory");
  const result = validated.defaults;
  const folders = validated.rules
    .filter((rule) => rule.kind === "folder" && contains(rule.path, directory))
    .sort((a, b) => a.path.length - b.path.length);
  for (const rule of folders) Object.assign(result, rule.models);
  const repo = validated.rules.find((rule) => rule.kind === "repo" && rule.path === directory);
  if (repo) Object.assign(result, repo.models);
  return result;
}

/**
 * Throws unless every resolved role is explicitly available. Empty inventories
 * fail closed; provider IDs, model IDs and variants are exact and case-sensitive.
 */
export function validateResolvedModels(
  resolved: Profile,
  inventory: readonly AvailableModel[],
): void {
  const selected = profile(resolved, false, "resolved");
  if (!Array.isArray(inventory) || inventory.length === 0) {
    throw new Error("Model inventory must be a nonempty array");
  }
  for (const entry of inventory) {
    const item = object(entry, "inventory model");
    identifier(item.providerID, "inventory model.providerID");
    identifier(item.id, "inventory model.id");
    if (item.variants !== undefined) {
      if (!Array.isArray(item.variants)) throw new Error("inventory model.variants must be an array");
      for (const variant of item.variants) identifier(variant, "inventory model variant");
    }
  }
  for (const role of roles) {
    const selectedModel = selected[role];
    const available = inventory.some((entry) =>
      entry.providerID === selectedModel.providerID && entry.id === selectedModel.id &&
      (selectedModel.variant === undefined || entry.variants?.includes(selectedModel.variant)),
    );
    if (!available) {
      throw new Error(`Unavailable model for ${role}: ${selectedModel.providerID}/${selectedModel.id}` +
        (selectedModel.variant === undefined ? "" : ` (${selectedModel.variant})`));
    }
  }
}
