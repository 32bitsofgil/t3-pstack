// The T3 sheet grammar and its check against an orchestrator_capabilities
// catalog. The fixture is a trimmed copy of a real catalog: Claude names its
// reasoning option `effort`, Codex and Grok name it `reasoningEffort`,
// Antigravity 1.5 names it `thought_level`, and an unauthenticated provider
// lists models it cannot run.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadModels } from "../tools/generate.mjs";
import { checkSheet, family, parseEntry, parseSheet, resolveEntry, resolveSheet } from "../plugins/pstack/skills/setup-pstack/scripts/t3-sheet.mjs";
import { t3Env } from "./session-hook-hosts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "plugins/pstack/skills/setup-pstack/scripts/t3-sheet.mjs");
const catalogPath = join(root, "tests/fixtures/t3-catalog.json");
const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
const { roles, tiers: defaults, retired } = loadModels();
const check = (text, over = catalog) => checkSheet(parseSheet(text), { roles, defaults, catalog: over, retired });
const PANEL = "interrogate reviewers";

describe("parseEntry", () => {
  test("keeps a Pi model ID that has its own provider prefix", () => {
    expect(parseEntry("pi/openai-codex/gpt-6.1-sol thinking=medium")).toEqual({
      providerInstanceId: "pi",
      model: "openai-codex/gpt-6.1-sol",
      options: { thinking: "medium" },
    });
    expect(family("openai-codex/gpt-6.1-sol")).toBe(family("gpt-6.1-sol"));
  });

  test("maps an entry onto a delegate_task target", () => {
    expect(parseEntry(" codex/gpt-6.1-sol reasoningEffort=xhigh serviceTier=priority ")).toEqual({
      providerInstanceId: "codex",
      model: "gpt-6.1-sol",
      options: { reasoningEffort: "xhigh", serviceTier: "priority" },
    });
  });

  test("inherit-parent and auto have no target and take no options", () => {
    expect(parseEntry("inherit-parent")).toBeNull();
    expect(parseEntry("auto")).toBeNull();
    expect(() => parseEntry("inherit-parent effort=high")).toThrow("inherit-parent takes no options");
  });

  test("splits at the first slash, so an OpenCode model ID keeps its own", () => {
    expect(parseEntry("opencode/openrouter/x-ai/grok-4.7 reasoningEffort=high")).toEqual({
      providerInstanceId: "opencode",
      model: "openrouter/x-ai/grok-4.7",
      options: { reasoningEffort: "high" },
    });
    expect(() => parseEntry("opencode/openrouter/")).toThrow("does not start with <providerInstanceId>/<modelId>");
  });

  test("a route prefix in the model ID does not decide its family", () => {
    expect(family("openrouter/x-ai/grok-4.7")).toBe("grok");
    expect(family("openrouter/anthropic/claude-opus-5-5")).toBe("claude");
    expect(family("gpt-6.1-sol")).toBe("gpt");
  });

  test("Fable is its own family, apart from the other Claude models", () => {
    expect(family("claude-fable-5-2")).toBe("claude-fable");
    expect(family("openrouter/anthropic/claude-fable-5-2")).toBe("claude-fable");
    expect(family("claude-opus-5-5")).toBe("claude");
  });

  test("family aliases map to their canonical diversity family, with or without route prefixes", () => {
    expect(family("opus")).toBe("claude");
    expect(family("sonnet")).toBe("claude");
    expect(family("haiku")).toBe("claude");
    expect(family("fable")).toBe("claude-fable");
    expect(family("gemini")).toBe("gemini");
    expect(family("gpt")).toBe("gpt");
    expect(family("grok")).toBe("grok");
    expect(family("claude-opus")).toBe("claude");
    expect(family("claude-fable")).toBe("claude-fable");
    expect(family("claude-sonnet")).toBe("claude");
    expect(family("claude-haiku")).toBe("claude");
    expect(family("pi/openai-codex/gpt")).toBe("gpt");
    expect(family("openrouter/anthropic/fable")).toBe("claude-fable");
    expect(family("openrouter/anthropic/opus")).toBe("claude");
  });

  test("rejects a bare alias, an @level, and a repeated option", () => {
    expect(() => parseEntry("opus")).toThrow("does not start with <providerInstanceId>/<modelId>");
    expect(() => parseEntry("claudeAgent/claude-opus-5-5 @high")).toThrow('"@high" is not <optionId>=<value>');
    expect(() => parseEntry("grok/grok-4.7 reasoningEffort=high reasoningEffort=low")).toThrow('sets "reasoningEffort" twice');
  });
});

describe("checkSheet without a catalog", () => {
  test("checks the grammar and the panel rule, not whether a target dispatches here", () => {
    expect(check("bug-fix: someprovider/unlisted-model effort=max\nsession hook: on\n", null)).toEqual([]);
    expect(check(`bug-fix: claude-opus\n${PANEL}: someprovider/claude-a, otherprovider/claude-b\n`, null)).toEqual([
      'bug-fix: "claude-opus" does not start with <providerInstanceId>/<modelId>',
      `${PANEL}: a panel needs at least two model families among its targets (inherit-parent does not count), got claude`,
    ]);
  });
});

describe("checkSheet against a catalog", () => {
  test("the default sheet setup-pstack writes dispatches", () => {
    const setup = readFileSync(join(root, "plugins/pstack/skills/setup-pstack/SKILL.md"), "utf8");
    const sheet = setup.match(/```markdown\n(# pstack model configuration \(T3\)[\s\S]*?)```/)[1];
    expect(parseSheet(sheet)).toHaveLength(roles.length + 1);
    expect(check(sheet)).toEqual([]);
  });

  test("names each entry that cannot dispatch here", () => {
    expect(
      check(
        [
          "bug-fix: claudeCode/claude-opus-5-5",
          "perf-issue: cursor/grok-4.7",
          "judgment and prose: grok/grok-9",
          "swarm workers: claudeAgent/claude-opus-5-5 reasoningEffort=high",
          "feature, refactoring: codex/gpt-6.1-sol reasoningEffort=extreme",
          "hillclimb: claudeAgent/claude-opus-5-5 fastMode=yes",
        ].join("\n"),
      ),
    ).toEqual([
      'bug-fix: claudeCode/claude-opus-5-5: no provider instance "claudeCode" in this T3',
      'perf-issue: cursor/grok-4.7: "cursor" cannot run child tasks (Provider is not authenticated.)',
      'judgment and prose: grok/grok-9: "grok" does not list model "grok-9"',
      'swarm workers: claudeAgent/claude-opus-5-5: no option "reasoningEffort" (has effort, fastMode)',
      "feature, refactoring: codex/gpt-6.1-sol: reasoningEffort=extreme is not one of low, medium, high, xhigh, max, ultra",
      "hillclimb: claudeAgent/claude-opus-5-5: fastMode=yes is not one of true, false",
    ]);
  });

  test("a catalog that lists each option's values as a plain array, as orchestrator_capabilities returns, checks values", () => {
    // A copy of a live orchestrator_capabilities result, trimmed to four
    // providers. Its claudeAgent lists claude-fable-5-1 (so the fable alias
    // resolves there), and it has no antigravity instance, so only the tier
    // defaults that name antigravity fail.
    const values = JSON.parse(readFileSync(join(root, "tests/fixtures/t3-catalog-values.json"), "utf8"));
    const problems = (lines) => check(lines.join("\n"), values);
    const missingDefault = (p) =>
      p.includes('(no line, tier default): antigravity/gemini: no provider instance "antigravity" in this T3');
    const valid = [
      "bug-fix: claudeAgent/claude-opus-5-5 effort=high fastMode=true",
      "feature, refactoring: codex/gpt-6.1-sol reasoningEffort=xhigh serviceTier=priority",
      "perf-issue: cursor/grok-4.7 reasoning_effort=high fastMode=false contextWindow=256k",
    ];
    expect(problems(valid).filter((p) => !missingDefault(p))).toEqual([]);
    expect(problems(valid).some(missingDefault)).toBe(true);
    const invalid = [
      "bug-fix: claudeAgent/claude-opus-5-5 effort=extreme",
      "hillclimb: claudeAgent/claude-opus-5-5 fastMode=yes",
      "judgment and prose: grok/grok-4.7 reasoningEffort=high",
    ];
    expect(problems(invalid).filter((p) => !missingDefault(p))).toEqual([
      "bug-fix: claudeAgent/claude-opus-5-5: effort=extreme is not one of low, medium, high, xhigh, max, ultracode, ultrathink",
      "hillclimb: claudeAgent/claude-opus-5-5: fastMode=yes is not one of false, true",
      'judgment and prose: grok/grok-4.7: "grok" cannot run child tasks (Provider instance is disabled.)',
    ]);
  });

  test("a model whose options are omitted or null reports the option instead of crashing", () => {
    for (const options of [undefined, null]) {
      const bare = structuredClone(catalog);
      bare.providers.find((p) => p.providerInstanceId === "claudeAgent").models.push({ id: "claude-x", options });
      expect(check("bug-fix: claudeAgent/claude-x effort=high", bare)).toEqual([
        'bug-fix: claudeAgent/claude-x: no option "effort" (has none)',
      ]);
    }
  });

  test("a role with no line is checked on its tier default, as on a machine without Antigravity", () => {
    const noGemini = structuredClone(catalog);
    noGemini.providers = noGemini.providers.filter((p) => p.providerInstanceId !== "antigravity");
    const panelRoles = roles.filter((r) => Array.isArray(defaults[r.tier])).map((r) => r.role);
    expect(check("session hook: on", noGemini)).toEqual(
      panelRoles.map(
        (role) => `${role} (no line, tier default): antigravity/gemini: no provider instance "antigravity" in this T3`,
      ),
    );
    const lines = panelRoles.map((role) => `${role}: claudeAgent/claude-opus-5-5, codex/gpt-6.1-sol`).join("\n");
    expect(check(lines, noGemini)).toEqual([]);
  });

  test("a panel on one family fails, whatever providers serve it", () => {
    expect(check(`${PANEL}: claudeAgent/claude-opus-5-5, codex_pool/claude-opus-5-5`)).toEqual([
      `${PANEL}: a panel needs at least two model families among its targets (inherit-parent does not count), got claude`,
    ]);
    expect(check(`${PANEL}: claudeAgent/claude-opus-5-5, grok/grok-4.7`)).toEqual([]);
    expect(check(`${PANEL}: claudeAgent/claude-fable-5-2 effort=high, claudeAgent/claude-opus-5-5`)).toEqual([]);
  });

  test("inherit-parent does not count toward a panel's two families", () => {
    expect(check(`${PANEL}: inherit-parent, grok/grok-4.7`)).toEqual([
      `${PANEL}: a panel needs at least two model families among its targets (inherit-parent does not count), got grok`,
    ]);
    expect(check(`${PANEL}: auto, claudeAgent/claude-fable-5-1, grok/grok-4.7`)).toEqual([]);
  });

  test("an option named like an Object prototype key is checked, not dropped", () => {
    expect(check("bug-fix: claudeAgent/claude-opus-5-5 __proto__=bogus")).toEqual([
      'bug-fix: claudeAgent/claude-opus-5-5: no option "__proto__" (has effort, fastMode)',
    ]);
  });

  test("a panel that repeats a target fails", () => {
    expect(check(`${PANEL}: claudeAgent/claude-opus-5-5, grok/grok-4.7, claudeAgent/claude-opus-5-5`)).toEqual([
      `${PANEL}: lists the same target twice`,
    ]);
  });

  test("a provider that cannot run cross-provider children fails, and its entries do not count as a family", () => {
    const noCross = structuredClone(catalog);
    noCross.providers.find((p) => p.providerInstanceId === "grok").canRunCrossProviderChildTask = false;
    expect(check(`${PANEL}: claudeAgent/claude-opus-5-5, grok/grok-4.7`, noCross)).toEqual([
      `${PANEL}: grok/grok-4.7: "grok" cannot run child tasks`,
      `${PANEL}: a panel needs at least two model families among its targets (inherit-parent does not count), got claude`,
    ]);
  });

  test("only a panel role takes a list", () => {
    expect(check("bug-fix: claudeAgent/claude-fable-5-1, grok/grok-4.7")).toEqual(["bug-fix: takes one entry, not a list"]);
  });

  test("the cross-judge pool takes a list of two families, as a panel does", () => {
    const pool = "arena cross-judge pool";
    expect(check(`${pool}: claudeAgent/claude-opus-5-5 effort=high, antigravity/gemini-4-carbon thought_level=high`)).toEqual([]);
    expect(check(`${pool}: claudeAgent/claude-opus-5-5 effort=high`)).toEqual([
      `${pool}: a panel needs at least two model families among its targets (inherit-parent does not count), got claude`,
    ]);
  });

  test("a role set twice fails rather than letting the last line win", () => {
    expect(check("swarm workers: grok/grok-4.7 effort=high\nswarm workers: grok/grok-4.7")).toEqual([
      'swarm workers: grok/grok-4.7: no option "effort" (has reasoningEffort)',
      '"swarm workers" appears twice; only one line may set it',
    ]);
  });

  test("a line shaped like a role line but malformed fails instead of being skipped", () => {
    const bad = [
      "bug-fix:  grok/grok-4.7",
      "hillclimb:",
      "  perf-issue: grok/grok-4.7",
      "Bug-fix: grok/grok-9",
      "- bug-fix: grok/grok-9",
      "`bug-fix`: grok/grok-9",
      "**bug-fix**: grok/grok-9",
      "1. bug-fix: grok/grok-9",
      "bug_fix: grok/grok-9",
      "Delete a line to use the tier default.",
    ];
    expect(check(bad.join("\n"))).toEqual(
      bad.map((_, i) => `line ${i + 1}: not a "<role>: <value>" line (lowercase role, one space after the colon, no indent or markup)`),
    );
  });

  test("CRLF line ends and a byte-order mark parse like plain lines", () => {
    expect(check("\uFEFFbug-fix: grok/grok-9\r\nsession hook: on\r\n")).toEqual([
      'bug-fix: grok/grok-9: "grok" does not list model "grok-9"',
    ]);
  });

  // 2.3.0 retired the how and why roles. Every sheet setup-pstack wrote before
  // that carries their four lines, which no skill reads now.
  test("a sheet written before the how and why roles retired still passes", () => {
    const released = [
      "# pstack model configuration (T3)",
      "",
      "feature, refactoring: claudeAgent/claude-opus-5-5 effort=xhigh",
      "strongest judgment: claudeAgent/claude-fable-5-1 effort=xhigh",
      "how explorer: claudeAgent/claude-opus-5-5 effort=medium",
      "how explainer: claudeAgent/claude-opus-5-5 effort=xhigh",
      "why investigators: claudeAgent/claude-opus-5-5 effort=medium",
      "why synthesizer: claudeAgent/claude-opus-5-5 effort=xhigh",
      `${PANEL}: claudeAgent/claude-fable-5-1 effort=xhigh, codex/gpt-6.1-sol reasoningEffort=xhigh`,
      "session hook: on",
    ];
    expect(check(released.join("\n"))).toEqual([]);
    expect(check("how explorer: provider-gone/model-gone")).toEqual([]);
  });

  // 2.4.0 retired hardest tasks (strongest judgment before upstream's 0.15.21),
  // the two reflect roles, and architect runners, with pstack 0.15.43. Every
  // sheet setup-pstack wrote before that carries their lines. 2.3.0 also wrote
  // Antigravity 1.4's `thinking_level`, which Antigravity 1.5 renamed
  // `thought_level`, so only that live line fails until /setup-pstack reruns.
  test("a sheet written by 2.3.0 passes the lines of the roles 2.4.0 retired", () => {
    const released = [
      "# defaults: 2",
      "# budget: large (xhigh)",
      "bug-fix: claudeAgent/claude-opus-5-5 effort=xhigh",
      "hardest tasks: claudeAgent/claude-fable-5-2 effort=max",
      "reflect tooling: claudeAgent/claude-opus-5-5 effort=high fastMode=true",
      "reflect judgment, divergent, synthesizer: claudeAgent/claude-opus-5-5 effort=xhigh",
      "arena cross-judge pool: claudeAgent/claude-fable-5-2 effort=high, claudeAgent/claude-opus-5-5 effort=high fastMode=true, antigravity/gemini-4-carbon thinking_level=high",
      "architect runners: claudeAgent/claude-fable-5-2 effort=high, claudeAgent/claude-opus-5-5 effort=high fastMode=true, antigravity/gemini-4-carbon thinking_level=high",
      "session hook: on",
    ];
    expect(check(released.join("\n"))).toEqual([
      'arena cross-judge pool: antigravity/gemini-4-carbon: no option "thinking_level" (has thought_level)',
    ]);
    expect(check("strongest judgment: provider-gone/model-gone\narchitect runners: provider-gone/model-gone")).toEqual([]);
  });

  test("default effort, an unknown role, and a bad hook value fail; headings and blank lines pass", () => {
    expect(check("# Sheet\n\ndefault effort: session\nhow critics: grok/grok-4.7\nsession hook: of")).toEqual([
      "default effort: T3 entries carry their own options; delete this line",
      '"how critics" is not a pstack role',
      'session hook: "of" is not on or off',
    ]);
  });
});

describe("family alias resolution", () => {
  const providerWith = (providerInstanceId, models) => ({
    providerInstanceId,
    driverKind: providerInstanceId,
    models,
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
  });

  const makeCatalog = (providers) => ({
    inheritedProviderInstanceId: "claudeAgent",
    inheritedModel: "claude-opus-5-6",
    providers,
  });

  test("resolves opus, fable, sonnet, gpt, and gemini to the newest numeric version even when older models are listed first", () => {
    const effort = [{ id: "effort", values: ["low", "medium", "high", "xhigh"] }];
    const reasoningEffort = [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }];
    const thought = [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"] }];
    const cat = makeCatalog([
      providerWith("claudeAgent", [
        { id: "claude-opus-5-5", options: effort },
        { id: "claude-opus-5-6", options: effort },
        { id: "claude-opus-5", options: effort },
        { id: "claude-fable-5-1", options: effort },
        { id: "claude-fable-5-2", options: effort },
        { id: "claude-sonnet-4-5", options: effort },
        { id: "claude-sonnet-5-0", options: effort },
      ]),
      providerWith("codex", [
        { id: "gpt-5.6-luna", options: reasoningEffort },
        { id: "gpt-6-luna", options: reasoningEffort },
        { id: "gpt-6.1-sol", options: reasoningEffort },
      ]),
      providerWith("antigravity", [
        { id: "gemini-3-flash", options: thought },
        { id: "gemini-4-neon", options: thought },
        { id: "gemini-4-carbon", options: thought },
      ]),
    ]);

    expect(resolveEntry(parseEntry("claudeAgent/opus effort=xhigh"), cat)).toEqual({
      target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: "xhigh" } },
      viaAlias: true,
      problems: [],
    });
    expect(resolveEntry(parseEntry("claudeAgent/fable effort=high"), cat).target.model).toBe("claude-fable-5-2");
    expect(resolveEntry(parseEntry("claudeAgent/sonnet effort=high"), cat).target.model).toBe("claude-sonnet-5-0");
    expect(resolveEntry(parseEntry("codex/gpt reasoningEffort=xhigh"), cat).target.model).toBe("gpt-6.1-sol");
    expect(resolveEntry(parseEntry("antigravity/gemini thought_level=xhigh"), cat).target.model).toBe("gemini-4-neon");

    // Multi-digit numeric segments compare numerically, not lexicographically.
    const multiDigit = makeCatalog([
      providerWith("claudeAgent", [
        { id: "claude-opus-5", options: effort },
        { id: "claude-opus-5-9", options: effort },
        { id: "claude-opus-5-10", options: effort },
      ]),
      providerWith("codex", [
        { id: "gpt-5.6-luna", options: reasoningEffort },
        { id: "gpt-6-luna", options: reasoningEffort },
      ]),
    ]);
    expect(resolveEntry(parseEntry("claudeAgent/claude-opus effort=high"), multiDigit).target.model).toBe("claude-opus-5-10");
    expect(resolveEntry(parseEntry("codex/gpt reasoningEffort=high"), multiDigit).target.model).toBe("gpt-6-luna");

    // Trailing zeros are equivalent, with ties broken by catalog order.
    const trailingZeroA = makeCatalog([
      providerWith("claudeAgent", [{ id: "claude-opus-5", options: effort }, { id: "claude-opus-5-0", options: effort }]),
    ]);
    const trailingZeroB = makeCatalog([
      providerWith("claudeAgent", [{ id: "claude-opus-5-0", options: effort }, { id: "claude-opus-5", options: effort }]),
    ]);
    expect(resolveEntry(parseEntry("claudeAgent/opus"), trailingZeroA).target.model).toBe("claude-opus-5");
    expect(resolveEntry(parseEntry("claudeAgent/opus"), trailingZeroB).target.model).toBe("claude-opus-5-0");
  });

  test("preserves catalog order when any matching candidate lacks a numeric version", () => {
    const thought = [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"] }];
    const heliumFirst = makeCatalog([
      providerWith("antigravity", [
        { id: "gemini-helium", options: thought },
        { id: "gemini-4-hydrogen", options: thought },
      ]),
    ]);
    const neonFirst = makeCatalog([
      providerWith("antigravity", [
        { id: "gemini-4-neon", options: thought },
        { id: "gemini-helium", options: thought },
      ]),
    ]);

    expect(resolveEntry(parseEntry("antigravity/gemini thought_level=xhigh"), heliumFirst).target.model).toBe("gemini-helium");
    expect(resolveEntry(parseEntry("antigravity/gemini thought_level=xhigh"), neonFirst).target.model).toBe("gemini-4-neon");
  });

  test("prefers unprefixed models for unprefixed aliases and preserves explicit route prefixes", () => {
    const mixed = makeCatalog([
      providerWith("opencode", [
        { id: "openrouter/anthropic/claude-opus-6-0", options: [] },
        { id: "claude-opus-5-5", options: [] },
      ]),
      providerWith("pi", [
        { id: "gpt-7.0", options: [] },
        { id: "openrouter/openai/gpt-6.5", options: [] },
        { id: "openai-codex/gpt-5.6-luna", options: [] },
        { id: "openai-codex/gpt-6.1-sol", options: [] },
      ]),
      providerWith("routedOnly", [
        { id: "anthropic/claude-opus-5-5", options: [] },
        { id: "anthropic/claude-opus-5-6", options: [] },
      ]),
    ]);

    expect(resolveEntry(parseEntry("opencode/opus"), mixed).target.model).toBe("claude-opus-5-5");
    expect(resolveEntry(parseEntry("pi/openai-codex/gpt"), mixed).target.model).toBe("openai-codex/gpt-6.1-sol");
    expect(resolveEntry(parseEntry("routedOnly/opus"), mixed).target.model).toBe("anthropic/claude-opus-5-6");
  });

  test("exact pinned model IDs match directly while missing pinned IDs fail without alias fallback", () => {
    const cat = makeCatalog([
      providerWith("claudeAgent", [
        { id: "claude-opus-5-6", options: [{ id: "effort", values: ["high", "xhigh"] }] },
        { id: "claude-opus-5-5", options: [{ id: "effort", values: ["high", "xhigh"] }] },
      ]),
      providerWith("grok", [{ id: "grok-4.7", options: [] }]),
    ]);

    const exact = resolveEntry(parseEntry("claudeAgent/claude-opus-5-5 effort=high"), cat);
    expect(exact).toEqual({
      target: { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } },
      viaAlias: false,
      problems: [],
    });

    expect(resolveEntry(parseEntry("grok/grok-9"), cat).problems).toEqual([
      'grok/grok-9: "grok" does not list model "grok-9"',
    ]);
    expect(resolveEntry(parseEntry("claudeAgent/claude-opus-9-9"), cat).problems).toEqual([
      'claudeAgent/claude-opus-9-9: "claudeAgent" does not list model "claude-opus-9-9"',
    ]);
    expect(check("bug-fix: claudeAgent/sonnet effort=high", catalog)).toEqual([
      'bug-fix: claudeAgent/sonnet: "claudeAgent" lists no model matching alias "sonnet"',
    ]);
  });

  test("validates options against the resolved concrete model and reports the resolved ID on errors", () => {
    const cat = structuredClone(catalog);
    cat.providers.find((p) => p.providerInstanceId === "claudeAgent").models.unshift({
      id: "claude-opus-5-6",
      options: [{ id: "effort", values: ["low", "medium", "high", "xhigh"] }],
    });

    expect(check("bug-fix: claudeAgent/opus effort=xhigh", cat)).toEqual([]);
    expect(check("bug-fix: claudeAgent/opus effort=max\nswarm workers: claudeAgent/opus reasoningEffort=high", cat)).toEqual([
      "bug-fix: claudeAgent/opus (resolved to claude-opus-5-6): effort=max is not one of low, medium, high, xhigh",
      'swarm workers: claudeAgent/opus (resolved to claude-opus-5-6): no option "reasoningEffort" (has effort)',
    ]);
  });

  test("detects duplicate resolved targets in panels and judges", () => {
    expect(
      check(`${PANEL}: claudeAgent/opus effort=high, grok/grok-4.7, claudeAgent/claude-opus-5-5 effort=high`),
    ).toEqual([
      `${PANEL}: lists the same target twice (resolved to claudeAgent/claude-opus-5-5 effort=high)`,
    ]);
    expect(
      check(`arena cross-judge pool: claudeAgent/opus effort=high, claudeAgent/claude-opus effort=high, antigravity/gemini thought_level=xhigh`),
    ).toEqual([
      "arena cross-judge pool: lists the same target twice (resolved to claudeAgent/claude-opus-5-5 effort=high)",
    ]);
  });

  test("enforces panel diversity on family aliases with and without a catalog", () => {
    const withSonnet = structuredClone(catalog);
    withSonnet.providers.find((p) => p.providerInstanceId === "claudeAgent").models.push({
      id: "claude-sonnet-5-5",
      options: [{ id: "effort", values: ["low", "medium", "high", "xhigh"] }],
    });

    for (const cat of [withSonnet, null]) {
      expect(check(`${PANEL}: claudeAgent/opus effort=high, claudeAgent/sonnet effort=high`, cat)).toEqual([
        `${PANEL}: a panel needs at least two model families among its targets (inherit-parent does not count), got claude`,
      ]);
      expect(check(`${PANEL}: claudeAgent/fable effort=high, claudeAgent/opus effort=high`, cat)).toEqual([]);
    }
  });

  test("resolveSheet returns resolved concrete targets for both sheet lines and tier defaults", () => {
    const result = resolveSheet(parseSheet("bug-fix: inherit-parent\nswarm workers: codex/gpt reasoningEffort=high\n"), {
      roles,
      defaults,
      catalog,
      retired,
    });
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.roles["bug-fix"]).toBeNull();
    expect(result.roles["swarm workers"]).toEqual({
      providerInstanceId: "codex",
      model: "gpt-6.1-sol",
      options: { reasoningEffort: "high" },
    });
    expect(result.roles["feature, refactoring"]).toEqual({
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: { effort: "xhigh" },
    });
    expect(result.roles["arena runners"]).toEqual([
      { providerInstanceId: "claudeAgent", model: "claude-fable-5-2", options: { effort: "high" } },
      { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } },
      { providerInstanceId: "antigravity", model: "gemini-4-neon", options: { thought_level: "xhigh" } },
    ]);
  });
});

// Each test spawns real node processes, and the first node start on a cold CI
// runner can take several seconds.
const CLI_TIMEOUT = 30_000;

describe("t3-sheet.mjs CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-sheet-"));
  const run = (path, sheet) => {
    writeFileSync(join(dir, "sheet.md"), sheet);
    return spawnSync("node", [path, join(dir, "sheet.md"), catalogPath], { encoding: "utf8" });
  };

  test("prints each problem and exits 1, through a symlink too", () => {
    symlinkSync(script, join(dir, "linked.mjs"));
    for (const path of [script, join(dir, "linked.mjs")]) {
      const result = run(path, "bug-fix: grok/grok-9\n");
      expect({ status: result.status, stdout: result.stdout }).toEqual({
        status: 1,
        stdout: 'bug-fix: grok/grok-9: "grok" does not list model "grok-9"\n',
      });
    }
  }, CLI_TIMEOUT);

  test("exits 0 on a sheet that dispatches", () => {
    expect(run(script, "bug-fix: grok/grok-4.7 reasoningEffort=xhigh\n").status).toBe(0);
  }, CLI_TIMEOUT);

  test("--resolve prints resolved JSON and exits 0 when valid, 1 when problems exist", () => {
    const runResolve = (sheet) => {
      writeFileSync(join(dir, "sheet.md"), sheet);
      return spawnSync("node", [script, "--resolve", join(dir, "sheet.md"), catalogPath], { encoding: "utf8" });
    };

    const ok = runResolve("bug-fix: claudeAgent/opus effort=high\nswarm workers: codex/gpt reasoningEffort=medium\n");
    expect(ok.status).toBe(0);
    const parsedOk = JSON.parse(ok.stdout);
    expect(parsedOk.ok).toBe(true);
    expect(parsedOk.problems).toEqual([]);
    expect(parsedOk.roles["bug-fix"]).toEqual({
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: { effort: "high" },
    });
    expect(parsedOk.roles["swarm workers"]).toEqual({
      providerInstanceId: "codex",
      model: "gpt-6.1-sol",
      options: { reasoningEffort: "medium" },
    });
    expect(parsedOk.roles["arena cross-judge pool"]).toEqual([
      { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } },
      { providerInstanceId: "antigravity", model: "gemini-4-neon", options: { thought_level: "xhigh" } },
    ]);

    const bad = runResolve("bug-fix: claudeAgent/sonnet effort=high\n");
    expect(bad.status).toBe(1);
    const parsedBad = JSON.parse(bad.stdout);
    expect(parsedBad.ok).toBe(false);
    expect(parsedBad.problems).toEqual([
      'bug-fix: claudeAgent/sonnet: "claudeAgent" lists no model matching alias "sonnet"',
    ]);
  }, CLI_TIMEOUT);
});

describe("the T3 session-start context", () => {
  const pluginRoot = join(root, "plugins/pstack");

  test.each(["claude", "codex"])("the %s hook tells the session to route and dispatch through T3", (runtime) => {
    const home = mkdtempSync(join(tmpdir(), "t3-session-"));
    const result = spawnSync("sh", [join(pluginRoot, "hooks/session-start.sh"), runtime], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_ROOT: pluginRoot, GIT_CONFIG_GLOBAL: "/dev/null", ...t3Env[runtime] },
    });
    expect(result.status).toBe(0);
    for (const phrase of ["t3-pstack:poteto-mode", "t3-pstack-models.md", "delegate_task"]) {
      expect(result.stdout).toContain(phrase);
    }
  });
});
