import { afterEach, describe, expect, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  clearProvider,
  formatHookBlock,
  getStatus,
  healthPath,
  markProvider,
  parseHealth,
  pruneExpired,
  runCli,
} from "../plugins/pstack/skills/setup-pstack/scripts/provider-health.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "plugins/pstack/skills/setup-pstack/scripts/provider-health.mjs");
const CLI_TIMEOUT = 30_000;

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix = "pstack-health-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("healthPath", () => {
  test("uses XDG_CONFIG_HOME when set and falls back to ~/.config", () => {
    expect(healthPath({}, "/home/tester")).toBe(join("/home/tester", ".config", "t3-pstack", "provider-health.json"));
    expect(healthPath({ XDG_CONFIG_HOME: "   " }, "/home/tester")).toBe(
      join("/home/tester", ".config", "t3-pstack", "provider-health.json"),
    );
    expect(healthPath({ XDG_CONFIG_HOME: "/custom/xdg" }, "/home/tester")).toBe(
      join("/custom/xdg", "t3-pstack", "provider-health.json"),
    );
  });
});

describe("provider-health state operations", () => {
  test("marks a provider with default 60m cooldown, custom minutes, and explicit --until", () => {
    const dir = makeTemp();
    const file = join(dir, "nested", "provider-health.json");
    const t0 = new Date("2026-12-30T12:00:00.000Z");

    const first = markProvider(file, "claudeAgent", { reason: "weekly limit\treached\nnow", now: t0 });
    expect(first.entry).toEqual({
      reason: "weekly limit reached now",
      markedAt: "2026-12-30T12:00:00.000Z",
      cooldownUntil: "2026-12-30T13:00:00.000Z",
    });

    const second = markProvider(file, "codex", { reason: "session quota exhausted", minutes: 30, now: t0 });
    expect(second.entry.cooldownUntil).toBe("2026-12-30T12:30:00.000Z");

    const third = markProvider(file, "antigravity/claude", {
      reason: "third-party quota",
      until: "2026-12-30T18:45:00Z",
      now: t0,
    });
    expect(third.entry.cooldownUntil).toBe("2026-12-30T18:45:00.000Z");

    const disk = JSON.parse(readFileSync(file, "utf8"));
    expect(disk).toEqual({
      version: 1,
      degraded: {
        "antigravity/claude": {
          reason: "third-party quota",
          markedAt: "2026-12-30T12:00:00.000Z",
          cooldownUntil: "2026-12-30T18:45:00.000Z",
        },
        claudeAgent: {
          reason: "weekly limit reached now",
          markedAt: "2026-12-30T12:00:00.000Z",
          cooldownUntil: "2026-12-30T13:00:00.000Z",
        },
        codex: {
          reason: "session quota exhausted",
          markedAt: "2026-12-30T12:00:00.000Z",
          cooldownUntil: "2026-12-30T12:30:00.000Z",
        },
      },
    });
    expect(readdirSync(join(dir, "nested"))).toEqual(["provider-health.json"]);
  });

  test("rejects invalid provider IDs, empty reasons, non-positive minutes, and past timestamps", () => {
    const file = join(makeTemp(), "provider-health.json");
    const t0 = new Date("2026-12-30T12:00:00.000Z");
    for (const badId of ["", "__proto__", "constructor", "prototype", "antigravity/__proto__", "antigravity/..", "antigravity/.", "/opus", "claude/", "claude//opus", "has space"]) {
      expect(() => markProvider(file, badId, { reason: "quota", now: t0 })).toThrow("invalid providerInstanceId");
    }
    expect(() => markProvider(file, "codex", { reason: "   \n\t ", now: t0 })).toThrow("--reason must be a non-empty string");
    expect(() => markProvider(file, "codex", { reason: "quota", minutes: 0, now: t0 })).toThrow("invalid --minutes");
    expect(() => markProvider(file, "codex", { reason: "quota", minutes: -5, now: t0 })).toThrow("invalid --minutes");
    expect(() => markProvider(file, "codex", { reason: "quota", minutes: 1e15, now: t0 })).toThrow("invalid --minutes");
    expect(() => markProvider(file, "codex", { reason: "quota", until: "not-a-date", now: t0 })).toThrow("invalid --until");
    expect(() => markProvider(file, "codex", { reason: "quota", until: "2026-12-30T11:59:59Z", now: t0 })).toThrow(
      "--until timestamp must be in the future",
    );
    expect(existsSync(file)).toBe(false);
  });

  test("prunes expired entries on status and keeps active entries intact", () => {
    const file = join(makeTemp(), "provider-health.json");
    const t0 = new Date("2026-12-30T12:00:00.000Z");
    markProvider(file, "codex", { reason: "short cooldown", minutes: 15, now: t0 });
    markProvider(file, "claudeAgent", { reason: "long cooldown", minutes: 90, now: t0 });

    const t1 = new Date("2026-12-30T12:30:00.000Z");
    const readOnly = getStatus(file, { now: t1, prune: false });
    expect(Object.keys(readOnly.degraded)).toEqual(["claudeAgent"]);
    expect(readOnly.pruned).toEqual(["codex"]);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).degraded)).toEqual(["claudeAgent", "codex"]);

    const pruned = getStatus(file, { now: t1, prune: true });
    expect(Object.keys(pruned.degraded)).toEqual(["claudeAgent"]);
    expect(pruned.pruned).toEqual(["codex"]);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).degraded)).toEqual(["claudeAgent"]);
  });

  test("clears one provider or all providers idempotently", () => {
    const file = join(makeTemp(), "provider-health.json");
    const t0 = new Date("2026-12-30T12:00:00.000Z");
    markProvider(file, "claudeAgent", { reason: "weekly cap", minutes: 60, now: t0 });
    markProvider(file, "codex", { reason: "session cap", minutes: 60, now: t0 });

    expect(clearProvider(file, "codex", { now: t0 }).cleared).toEqual(["codex"]);
    expect(clearProvider(file, "codex", { now: t0 }).cleared).toEqual([]);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).degraded)).toEqual(["claudeAgent"]);

    expect(clearProvider(file, undefined, { all: true, now: t0 }).cleared).toEqual(["claudeAgent"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, degraded: {} });
  });

  test("writes atomically through a symlink without replacing the link", () => {
    const dir = makeTemp();
    const target = join(dir, "real-health.json");
    const link = join(dir, "provider-health.json");
    writeFileSync(target, JSON.stringify({ version: 1, degraded: {} }) + "\n");
    symlinkSync(target, link);

    const t0 = new Date("2026-12-30T12:00:00.000Z");
    markProvider(link, "claudeAgent", { reason: "quota", minutes: 45, now: t0 });
    expect(JSON.parse(readFileSync(target, "utf8")).degraded.claudeAgent.reason).toBe("quota");
    expect(readdirSync(dir).sort()).toEqual(["provider-health.json", "real-health.json"]);
  });

  test("recovers gracefully from missing, corrupt, wrong-version, and directory files", () => {
    const dir = makeTemp();
    const missing = join(dir, "missing.json");
    expect(getStatus(missing)).toEqual({ version: 1, degraded: {}, pruned: [], corrupt: false });

    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{not json");
    expect(getStatus(broken)).toEqual({ version: 1, degraded: {}, pruned: [], corrupt: true });
    expect(readFileSync(broken, "utf8")).toBe("{not json");

    const wrongVersion = join(dir, "v2.json");
    writeFileSync(wrongVersion, JSON.stringify({ version: 2, degraded: {} }));
    expect(getStatus(wrongVersion)).toEqual({ version: 1, degraded: {}, pruned: [], corrupt: true });

    const asDir = join(dir, "dir.json");
    mkdirSync(asDir);
    expect(getStatus(asDir)).toEqual({ version: 1, degraded: {}, pruned: [], corrupt: true });

    const partial = parseHealth(
      JSON.stringify({
        version: 1,
        degraded: {
          claudeAgent: { reason: "limit", markedAt: "2026-12-30T12:00:00Z", cooldownUntil: "2026-12-30T13:00:00Z" },
          badEntry: { reason: "", markedAt: "nope", cooldownUntil: "nope" },
          nonStringReason: { reason: 123, markedAt: "2026-12-30T12:00:00Z", cooldownUntil: "2026-12-30T13:00:00Z" },
          __proto__: { reason: "evil", markedAt: "2026-12-30T12:00:00Z", cooldownUntil: "2026-12-30T13:00:00Z" },
        },
      }),
    );
    expect(partial.corrupt).toBe(true);
    expect(Object.keys(partial.state.degraded)).toEqual(["claudeAgent"]);

    const healed = markProvider(broken, "codex", { reason: "quota", minutes: 30, now: new Date("2026-12-30T12:00:00Z") });
    expect(Object.keys(healed.degraded)).toEqual(["codex"]);
    expect(JSON.parse(readFileSync(broken, "utf8")).version).toBe(1);
  });

  test("formats deterministic hook output and omits expired entries", () => {
    const t0 = new Date("2026-12-30T12:00:00.000Z");
    const state = {
      version: 1,
      degraded: {
        codex: { reason: "weekly cap", markedAt: t0.toISOString(), cooldownUntil: "2026-12-30T13:00:00.000Z" },
        claudeAgent: { reason: "session cap", markedAt: t0.toISOString(), cooldownUntil: "2026-12-30T14:00:00.000Z" },
        grok: { reason: "old", markedAt: "2026-12-30T10:00:00.000Z", cooldownUntil: "2026-12-30T11:00:00.000Z" },
      },
    };
    expect(formatHookBlock(state, t0)).toBe(
      [
        "Degraded providers (skip until reset):",
        "- claudeAgent: session cap (until 2026-12-30T14:00:00.000Z)",
        "- codex: weekly cap (until 2026-12-30T13:00:00.000Z)",
      ].join("\n"),
    );
    expect(pruneExpired(state, new Date("2026-12-30T15:00:00.000Z")).state.degraded).toEqual({});
    expect(formatHookBlock(state, new Date("2026-12-30T15:00:00.000Z"))).toBe("");
    expect(
      pruneExpired(
        { version: 1, degraded: { bad: { reason: "x", markedAt: "not-a-date", cooldownUntil: "2026-12-30T14:00:00.000Z" } } },
        t0,
      ),
    ).toEqual({ state: { version: 1, degraded: {} }, pruned: ["bad"] });
  });
});

describe("provider-health.mjs CLI", () => {
  test("keeps cooldowns from concurrent marks on one health file", async () => {
    const file = join(makeTemp(), "provider-health.json");
    const run = promisify(execFile);
    const ids = Array.from({ length: 32 }, (_, i) => `provider-${i}`);
    const results = await Promise.allSettled(ids.map((id) =>
      run("node", [script, "mark", id, "--reason", "quota", "--file", file]),
    ));
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);

    const { stdout } = await run("node", [script, "status", "--json", "--file", file]);
    expect(Object.keys(JSON.parse(stdout).degraded).sort()).toEqual(ids.sort());
  }, CLI_TIMEOUT);

  test("runCli handles mark, status, --json, --hook, clear, and invalid arguments", () => {
    const dir = makeTemp();
    const env = { XDG_CONFIG_HOME: dir };
    const t0 = new Date("2026-12-30T12:00:00.000Z");

    expect(runCli(["status"], { env, now: t0 })).toEqual({ status: 0, stdout: "ok: no degraded providers\n", stderr: "" });
    expect(runCli(["status", "--hook"], { env, now: t0 })).toEqual({ status: 0, stdout: "", stderr: "" });

    const marked = runCli(["mark", "claudeAgent", "--reason", "quota limit", "--minutes", "90"], { env, now: t0 });
    expect(marked.status).toBe(0);
    expect(marked.stdout).toContain("marked claudeAgent degraded until 2026-12-30T13:30:00.000Z: quota limit");

    const jsonOut = runCli(["status", "--json"], { env, now: t0 });
    expect(jsonOut.status).toBe(0);
    expect(JSON.parse(jsonOut.stdout)).toEqual({
      version: 1,
      degraded: {
        claudeAgent: {
          reason: "quota limit",
          markedAt: "2026-12-30T12:00:00.000Z",
          cooldownUntil: "2026-12-30T13:30:00.000Z",
        },
      },
    });

    const hookOut = runCli(["status", "--hook"], { env, now: t0 });
    expect(hookOut).toEqual({
      status: 0,
      stdout: "Degraded providers (skip until reset):\n- claudeAgent: quota limit (until 2026-12-30T13:30:00.000Z)\n",
      stderr: "",
    });

    expect(runCli(["clear", "--all"], { env, now: t0 })).toEqual({
      status: 0,
      stdout: "cleared 1 degraded provider\n",
      stderr: "",
    });
    expect(runCli(["mark", "claudeAgent", "--reason", "x", "--minutes", "10", "--until", "2026-12-30T13:00:00Z"], { env, now: t0 }).status).toBe(2);
    expect(runCli(["status", "--reason", "unexpected"], { env, now: t0 }).status).toBe(2);
    expect(runCli(["clear", "claudeAgent", "--json"], { env, now: t0 }).status).toBe(2);
    expect(runCli(["unknown"], { env, now: t0 }).status).toBe(2);
  });

  test("executes directly via node and through a symlink", () => {
    const dir = makeTemp();
    const link = join(dir, "linked-health.mjs");
    const file = join(dir, "provider-health.json");
    symlinkSync(script, link);

    for (const bin of [script, link]) {
      const m = spawnSync("node", [bin, "mark", "codex", "--reason", "weekly limit", "--minutes", "30", "--file", file], {
        encoding: "utf8",
      });
      expect(m.status).toBe(0);
      const s = spawnSync("node", [bin, "status", "--hook", "--file", file], { encoding: "utf8" });
      expect(s.status).toBe(0);
      expect(s.stdout).toContain("Degraded providers (skip until reset):\n- codex: weekly limit (until ");
      const c = spawnSync("node", [bin, "clear", "codex", "--file", file], { encoding: "utf8" });
      expect(c.status).toBe(0);
      expect(c.stdout).toBe("cleared codex\n");
    }
  }, CLI_TIMEOUT);
});
