#!/usr/bin/env node
// The T3 override sheet: one `<role>: <entry>` line per role, or a
// comma-separated list for a panel role. An entry is
// `<providerInstanceId>/<modelOrAlias>` plus `<optionId>=<value>` pairs, or
// `inherit-parent` (alias `auto`). An entry maps one to one onto a
// `delegate_task` target, so this file is the only place the grammar lives:
// the generator checks the models.json tiers with it, and setup-pstack checks
// a sheet against the live `orchestrator_capabilities` catalog with it.
//
//   node t3-sheet.mjs <sheet.md> <catalog.json>
//   node t3-sheet.mjs --resolve <sheet.md> <catalog.json>
//
// prints one line per problem (or JSON `{ ok, roles, problems }` with
// `--resolve`) and exits 1 when there is any problem.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const INHERIT = ["inherit-parent", "auto"];
const HOOK_VALUES = ["on", "off"];

const ALIAS_SPECS = {
  opus: { family: "claude", match: /^claude-opus(?:-|$)/, versionPrefix: /^claude-opus-/ },
  fable: { family: "claude-fable", match: /^claude-fable(?:-|$)/, versionPrefix: /^claude-fable-/ },
  sonnet: { family: "claude", match: /^claude-sonnet(?:-|$)/, versionPrefix: /^claude-sonnet-/ },
  haiku: { family: "claude", match: /^claude-haiku(?:-|$)/, versionPrefix: /^claude-haiku-/ },
  gemini: { family: "gemini", match: /^gemini(?:-|$)/, versionPrefix: /^gemini-/ },
  gpt: { family: "gpt", match: /^gpt(?:-|$)/, versionPrefix: /^gpt-/ },
  grok: { family: "grok", match: /^grok(?:-|$)/, versionPrefix: /^grok-/ },
};

export const MODEL_ALIASES = Object.freeze({
  opus: ALIAS_SPECS.opus,
  "claude-opus": ALIAS_SPECS.opus,
  fable: ALIAS_SPECS.fable,
  "claude-fable": ALIAS_SPECS.fable,
  sonnet: ALIAS_SPECS.sonnet,
  "claude-sonnet": ALIAS_SPECS.sonnet,
  haiku: ALIAS_SPECS.haiku,
  "claude-haiku": ALIAS_SPECS.haiku,
  gemini: ALIAS_SPECS.gemini,
  gpt: ALIAS_SPECS.gpt,
  grok: ALIAS_SPECS.grok,
});

function splitModel(model) {
  const slash = model.lastIndexOf("/");
  return slash === -1 ? { prefix: "", tail: model } : { prefix: model.slice(0, slash + 1), tail: model.slice(slash + 1) };
}

function copyOptions(options) {
  return Object.assign(Object.create(null), options);
}

function targetKey({ providerInstanceId, model, options }) {
  const pairs = Object.keys(options)
    .sort()
    .map((id) => `${id}=${options[id]}`)
    .join(" ");
  return pairs ? `${providerInstanceId}/${model} ${pairs}` : `${providerInstanceId}/${model}`;
}

function extractVersion(id, spec) {
  const { tail } = splitModel(id);
  if (!spec.versionPrefix.test(tail)) return null;
  const rest = tail.replace(spec.versionPrefix, "");
  const match = rest.match(/^(\d+(?:[.-]\d+)*)/);
  return match ? match[1].split(/[.-]/).map(Number) : null;
}

function compareVersions(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function pickNewest(candidates, spec) {
  const versioned = candidates.map((model) => ({ model, version: extractVersion(model.id, spec) }));
  if (versioned.some((c) => !c.version)) return candidates[0];
  let best = versioned[0];
  for (let i = 1; i < versioned.length; i++) {
    if (compareVersions(versioned[i].version, best.version) > 0) best = versioned[i];
  }
  return best.model;
}

// Throws on a malformed entry; returns null for an inherit alias.
export function parseEntry(text) {
  const [target, ...pairs] = text.trim().split(/\s+/);
  if (INHERIT.includes(target)) {
    if (pairs.length) throw new Error(`"${text.trim()}": ${target} takes no options`);
    return null;
  }
  const match = target.match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/);
  if (!match) throw new Error(`"${text.trim()}" does not start with <providerInstanceId>/<modelId>`);
  const options = Object.create(null);
  for (const pair of pairs) {
    const option = pair.match(/^([A-Za-z0-9_]+)=([A-Za-z0-9._-]+)$/);
    if (!option) throw new Error(`"${text.trim()}": "${pair}" is not <optionId>=<value>`);
    if (option[1] in options) throw new Error(`"${text.trim()}" sets "${option[1]}" twice`);
    options[option[1]] = option[2];
  }
  return { providerInstanceId: match[1], model: match[2], options };
}

// The family is the first segment (`claude`, `gpt`, `gemini`) of the model ID's
// last `/` part, so a Claude model served by a Codex-driver pool still counts as
// Claude, and an OpenCode route prefix such as `openrouter/` decides nothing.
// Family aliases resolve to their canonical diversity family, and Fable is its
// own family, `claude-fable`, as Lauren's pstack has it since 0.15.42.
export function family(model) {
  const id = splitModel(model).tail;
  if (Object.hasOwn(MODEL_ALIASES, id)) return MODEL_ALIASES[id].family;
  return MODEL_ALIASES.fable.match.test(id) ? MODEL_ALIASES.fable.family : id.split("-")[0];
}

// A panel's families among its concrete targets. An inherit entry does not
// count: one sheet serves every thread on the machine, so its family depends on
// the thread that dispatches.
export function panelFamilies(entries) {
  return new Set(entries.filter(Boolean).map((e) => family(e.model)));
}

// Every line but blank lines and `#` headings, as `{ line, key, value }`, with
// no key or value when the line is not exactly `<key>: <value>`. setup-pstack
// writes the sheet, so it holds no prose, and one strict rule leaves no shape a
// misspelled role line can slip through.
export function parseSheet(markdown) {
  return markdown
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .flatMap((line, i) => {
      if (line.trim() === "" || line.startsWith("#")) return [];
      const match = line.match(/^([a-z][a-z ,-]*[a-z]): (\S(?:.*\S)?)$/);
      return [{ line: i + 1, key: match?.[1], value: match?.[2] }];
    });
}

// Resolves a parsed entry against an `orchestrator_capabilities` catalog.
// Exact model ID matches always win first; otherwise a known family alias
// resolves to the newest matching model on that provider instance.
export function resolveEntry(entry, catalog) {
  if (!entry) return { target: null, viaAlias: false, problems: [] };
  if (!catalog) {
    return {
      target: { providerInstanceId: entry.providerInstanceId, model: entry.model, options: copyOptions(entry.options) },
      viaAlias: false,
      problems: [],
    };
  }
  const { providerInstanceId, model, options } = entry;
  const at = `${providerInstanceId}/${model}`;
  const provider = catalog.providers.find((p) => p.providerInstanceId === providerInstanceId);
  if (!provider) {
    return { target: null, viaAlias: false, problems: [`${at}: no provider instance "${providerInstanceId}" in this T3`] };
  }
  if (!provider.canRunChildTask || provider.canRunCrossProviderChildTask === false) {
    const why = (provider.constraints ?? []).join(" ");
    return {
      target: null,
      viaAlias: false,
      problems: [`${at}: "${providerInstanceId}" cannot run child tasks${why ? ` (${why})` : ""}`],
    };
  }
  const models = provider.models ?? [];
  let listed = models.find((m) => m.id === model);
  let viaAlias = false;
  if (!listed) {
    const { prefix, tail } = splitModel(model);
    const spec = Object.hasOwn(MODEL_ALIASES, tail) ? MODEL_ALIASES[tail] : null;
    if (!spec) {
      return {
        target: null,
        viaAlias: false,
        problems: [`${at}: "${providerInstanceId}" does not list model "${model}"`],
      };
    }
    let matches = models.filter((m) => {
      const parts = splitModel(m.id);
      if (prefix && parts.prefix !== prefix) return false;
      return spec.match.test(parts.tail);
    });
    if (!prefix) {
      const unprefixed = matches.filter((m) => !m.id.includes("/"));
      if (unprefixed.length) matches = unprefixed;
    }
    if (!matches.length) {
      return {
        target: null,
        viaAlias: true,
        problems: [`${at}: "${providerInstanceId}" lists no model matching alias "${model}"`],
      };
    }
    listed = pickNewest(matches, spec);
    viaAlias = true;
  }
  const label = viaAlias ? `${at} (resolved to ${listed.id})` : at;
  const known = listed.options ?? [];
  const problems = [];
  for (const [id, value] of Object.entries(options)) {
    const option = known.find((o) => o.id === id);
    const allowed = allowedValues(option);
    if (!option) problems.push(`${label}: no option "${id}" (has ${known.map((o) => o.id).join(", ") || "none"})`);
    else if (!allowed.includes(value)) problems.push(`${label}: ${id}=${value} is not one of ${allowed.join(", ")}`);
  }
  return {
    target: { providerInstanceId, model: listed.id, options: copyOptions(options) },
    viaAlias,
    problems,
  };
}

// Validates and resolves a parsed sheet for the role vocabulary of models.json
// (each role with its `tier`, and the `alias` a released sheet may still use),
// its tier defaults, and an `orchestrator_capabilities` catalog. A role whose
// tier default is a list, a panel or the cross-judge pool, takes a list that
// spans two model families. A role with no line runs on its tier's default, so
// that default must dispatch here too.
// A `retired` role's line is one a released sheet still carries and no skill
// reads, so it passes unchecked until setup-pstack drops it.
// With no catalog, as in the installer's doctor, only the grammar is checked.
export function resolveSheet(sheet, { roles, defaults, catalog, retired = [] }) {
  const problems = [];
  const resolved = {};
  const byRole = new Map(roles.flatMap((r) => [[r.role, r], ...(r.alias ? [[r.alias, r]] : [])]));
  const seen = new Set();
  for (const { line, key, value } of sheet) {
    if (!key) {
      problems.push(`line ${line}: not a "<role>: <value>" line (lowercase role, one space after the colon, no indent or markup)`);
      continue;
    }
    if (retired.includes(key)) continue;
    const canonical = byRole.get(key)?.role ?? key;
    const duplicateRole = seen.has(canonical);
    if (duplicateRole) problems.push(`"${key}" appears twice; only one line may set it`);
    seen.add(canonical);
    if (key === "session hook") {
      if (!HOOK_VALUES.includes(value)) problems.push(`session hook: "${value}" is not on or off`);
      continue;
    }
    if (key === "default effort") {
      problems.push("default effort: T3 entries carry their own options; delete this line");
      continue;
    }
    const role = byRole.get(key);
    if (!role) {
      problems.push(`"${key}" is not a pstack role`);
      continue;
    }
    const texts = value.split(",");
    const isList = Array.isArray(defaults[role.tier]);
    if (!isList && texts.length > 1) problems.push(`${key}: takes one entry, not a list`);
    const entries = [];
    for (const text of texts) {
      try {
        entries.push(parseEntry(text));
      } catch (err) {
        problems.push(`${key}: ${err.message}`);
      }
    }
    const runnable = [];
    const roleTargets = [];
    for (const entry of entries) {
      if (!entry) {
        roleTargets.push(null);
        continue;
      }
      const res = resolveEntry(entry, catalog);
      problems.push(...res.problems.map((p) => `${key}: ${p}`));
      if (!res.problems.length) {
        runnable.push(res.target);
        roleTargets.push(res.target);
      }
    }
    const targets = texts.map((t) => t.trim()).filter((t) => !INHERIT.includes(t));
    if (new Set(targets).size < targets.length) {
      problems.push(`${key}: lists the same target twice`);
    } else if (catalog) {
      const seenKeys = new Set();
      let duplicate = null;
      for (const target of runnable) {
        const rk = targetKey(target);
        if (seenKeys.has(rk)) {
          duplicate = rk;
          break;
        }
        seenKeys.add(rk);
      }
      if (duplicate) problems.push(`${key}: lists the same target twice (resolved to ${duplicate})`);
    }
    if (isList) {
      const families = panelFamilies(runnable);
      if (families.size < 2) {
        problems.push(
          `${key}: a panel needs at least two model families among its targets (inherit-parent does not count), got ${[...families].join(", ") || "none"}`,
        );
      }
    }
    if (!duplicateRole) {
      resolved[canonical] = isList ? roleTargets : (roleTargets[0] ?? null);
    }
  }
  for (const role of roles.filter((r) => !seen.has(r.role))) {
    const isList = Array.isArray(defaults[role.tier]);
    const roleTargets = [];
    for (const entryText of [defaults[role.tier]].flat()) {
      const res = resolveEntry(parseEntry(entryText), catalog);
      problems.push(...res.problems.map((p) => `${role.role} (no line, tier default): ${p}`));
      if (!res.problems.length) roleTargets.push(res.target);
    }
    resolved[role.role] = isList ? roleTargets : (roleTargets[0] ?? null);
  }
  return { ok: problems.length === 0, roles: resolved, problems };
}

export function checkSheet(sheet, options) {
  return resolveSheet(sheet, options).problems;
}

// orchestrator_capabilities lists an option's values as a plain array, with
// booleans as JSON booleans. The `type` and `options: [{ id }]` shape is
// still read for catalogs saved in that form.
function allowedValues(option) {
  if (Array.isArray(option?.values)) return option.values.map(String);
  if (option?.type === "boolean") return ["true", "false"];
  return (option?.options ?? []).map((o) => o.id);
}

const invoked = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const resolveMode = args[0] === "--resolve";
  const [sheetPath, catalogPath] = resolveMode ? args.slice(1) : args;
  if (!sheetPath || !catalogPath || args.length !== (resolveMode ? 3 : 2)) {
    console.error("usage: t3-sheet.mjs [--resolve] <sheet.md> <catalog.json>");
    process.exit(2);
  }
  const { roles, tiers, retired } = JSON.parse(readFileSync(new URL("../../../models.json", import.meta.url), "utf8"));
  const result = resolveSheet(parseSheet(readFileSync(sheetPath, "utf8")), {
    roles,
    defaults: tiers,
    catalog: JSON.parse(readFileSync(catalogPath, "utf8")),
    retired,
  });
  if (resolveMode) {
    console.log(JSON.stringify(result, null, 2));
    if (result.problems.length) process.exit(1);
  } else {
    for (const problem of result.problems) console.log(problem);
    if (result.problems.length) process.exit(1);
    console.log("ok: every role line parses and dispatches on this T3");
  }
}
