#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const HEALTH_VERSION = 1;
export const DEFAULT_COOLDOWN_MINUTES = 60;

const TARGET_KEY_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", ".", ".."]);
const LOCK_WAIT_MS = 5_000;
const lockWait = new Int32Array(new SharedArrayBuffer(4));

function emptyDegraded() {
  return Object.create(null);
}

function emptyState() {
  return { version: HEALTH_VERSION, degraded: emptyDegraded() };
}

function toNowMs(now) {
  const ms = now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(String(now));
  if (!Number.isFinite(ms)) throw new Error("invalid timestamp for now");
  return ms;
}

export function sanitizeReason(reason) {
  return String(reason ?? "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}

export function isValidProviderId(id) {
  if (typeof id !== "string" || !TARGET_KEY_RE.test(id)) return false;
  return id.split("/").every((segment) => !FORBIDDEN_KEYS.has(segment));
}

export function healthPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME?.trim() ? resolve(env.XDG_CONFIG_HOME.trim()) : join(home, ".config");
  return join(base, "t3-pstack", "provider-health.json");
}

export function parseHealth(raw) {
  let data = raw;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data.replace(/^\uFEFF/, ""));
    } catch {
      return { state: emptyState(), corrupt: true };
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== HEALTH_VERSION) {
    return { state: emptyState(), corrupt: true };
  }
  if (!data.degraded || typeof data.degraded !== "object" || Array.isArray(data.degraded)) {
    return { state: emptyState(), corrupt: true };
  }
  const degraded = emptyDegraded();
  let corrupt = false;
  for (const id of Object.keys(data.degraded).sort()) {
    if (!isValidProviderId(id)) {
      corrupt = true;
      continue;
    }
    const entry = data.degraded[id];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      corrupt = true;
      continue;
    }
    const reason = typeof entry.reason === "string" ? sanitizeReason(entry.reason) : "";
    const markedMs = typeof entry.markedAt === "string" ? Date.parse(entry.markedAt) : NaN;
    const untilMs = typeof entry.cooldownUntil === "string" ? Date.parse(entry.cooldownUntil) : NaN;
    if (!reason || !Number.isFinite(markedMs) || !Number.isFinite(untilMs)) {
      corrupt = true;
      continue;
    }
    degraded[id] = {
      reason,
      markedAt: new Date(markedMs).toISOString(),
      cooldownUntil: new Date(untilMs).toISOString(),
    };
  }
  return { state: { version: HEALTH_VERSION, degraded }, corrupt };
}

export function pruneExpired(state, now = new Date()) {
  const nowMs = toNowMs(now);
  const degraded = emptyDegraded();
  const pruned = [];
  const source = state?.degraded ?? {};
  for (const id of Object.keys(source).sort()) {
    if (!isValidProviderId(id)) continue;
    const entry = source[id];
    const reason = typeof entry?.reason === "string" ? sanitizeReason(entry.reason) : "";
    const markedMs = typeof entry?.markedAt === "string" ? Date.parse(entry.markedAt) : NaN;
    const untilMs = typeof entry?.cooldownUntil === "string" ? Date.parse(entry.cooldownUntil) : NaN;
    if (reason && Number.isFinite(markedMs) && Number.isFinite(untilMs) && untilMs > nowMs) {
      degraded[id] = {
        reason,
        markedAt: new Date(markedMs).toISOString(),
        cooldownUntil: new Date(untilMs).toISOString(),
      };
    } else {
      pruned.push(id);
    }
  }
  return { state: { version: HEALTH_VERSION, degraded }, pruned };
}

function readRawHealth(filePath) {
  if (!existsSync(filePath)) return { exists: false, state: emptyState(), corrupt: false };
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { exists: true, state: emptyState(), corrupt: true };
  try {
    const text = readFileSync(filePath, "utf8");
    const parsed = parseHealth(text);
    return { exists: true, state: parsed.state, corrupt: parsed.corrupt };
  } catch {
    return { exists: true, state: emptyState(), corrupt: true };
  }
}

function removeAbandonedLock(lock) {
  try {
    const entries = readdirSync(lock);
    if (entries.length) {
      const [owner] = entries;
      const match = /^(\d+)-[a-f0-9-]+$/.exec(owner);
      if (entries.length !== 1 || !match) return;
      try {
        process.kill(Number(match[1]), 0);
        return;
      } catch (err) {
        if (err.code !== "ESRCH") return;
      }
      rmSync(join(lock, owner), { force: true });
    }
    rmdirSync(lock);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
  }
}

function withHealthLock(filePath, update) {
  const path = resolve(filePath);
  mkdirSync(dirname(path), { recursive: true });
  const target = existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path));
  const lock = `${target}.lock`;
  const staging = mkdtempSync(`${lock}.`);
  try {
    writeFileSync(join(staging, `${process.pid}-${randomUUID()}`), "");
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        renameSync(staging, lock);
        break;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(err.code)) throw err;
        removeAbandonedLock(lock);
        if (performance.now() >= deadline) throw new Error(`timed out waiting for ${lock}`);
        Atomics.wait(lockWait, 0, 0, 10);
      }
    }
    try {
      return update(target);
    } finally {
      renameSync(lock, staging);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function writeHealthAtomic(target, state) {
  const ordered = {};
  for (const id of Object.keys(state.degraded ?? {}).sort()) {
    if (isValidProviderId(id)) ordered[id] = state.degraded[id];
  }
  const payload = JSON.stringify({ version: HEALTH_VERSION, degraded: ordered }, null, 2) + "\n";
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.t3-pstack.tmp`);
  try {
    writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function getStatus(filePath, { now = new Date(), prune = true } = {}) {
  const raw = readRawHealth(filePath);
  const { state, pruned } = pruneExpired(raw.state, now);
  if (prune && !raw.corrupt && pruned.length > 0) {
    return withHealthLock(filePath, (target) => {
      const latest = getStatus(target, { now, prune: false });
      if (!latest.corrupt && latest.pruned.length > 0) writeHealthAtomic(target, latest);
      return latest;
    });
  }
  return { version: HEALTH_VERSION, degraded: { ...state.degraded }, pruned, corrupt: raw.corrupt };
}

export function markProvider(
  filePath,
  providerInstanceId,
  { reason, minutes = DEFAULT_COOLDOWN_MINUTES, until, now = new Date() } = {},
) {
  if (!isValidProviderId(providerInstanceId)) {
    throw new Error(`invalid providerInstanceId "${providerInstanceId}"`);
  }
  const cleanReason = sanitizeReason(reason);
  if (!cleanReason) {
    throw new Error("--reason must be a non-empty string");
  }
  const nowMs = toNowMs(now);
  let untilMs;
  if (until !== undefined) {
    untilMs = Date.parse(String(until));
    if (!Number.isFinite(untilMs)) throw new Error(`invalid --until timestamp "${until}"`);
    if (untilMs <= nowMs) throw new Error("--until timestamp must be in the future");
  } else {
    const mins = Number(minutes);
    if (!Number.isFinite(mins) || mins <= 0) throw new Error(`invalid --minutes "${minutes}" (must be > 0)`);
    untilMs = nowMs + mins * 60_000;
    if (!Number.isFinite(untilMs) || !Number.isFinite(new Date(untilMs).getTime())) {
      throw new Error(`invalid --minutes "${minutes}" (exceeds valid date range)`);
    }
  }
  const entry = {
    reason: cleanReason,
    markedAt: new Date(nowMs).toISOString(),
    cooldownUntil: new Date(untilMs).toISOString(),
  };
  return withHealthLock(filePath, (target) => {
    const { state } = pruneExpired(readRawHealth(target).state, nowMs);
    state.degraded[providerInstanceId] = entry;
    writeHealthAtomic(target, state);
    return { version: HEALTH_VERSION, degraded: { ...state.degraded }, entry };
  });
}

export function clearProvider(filePath, providerInstanceId, { all = false, now = new Date() } = {}) {
  if (!all && !isValidProviderId(providerInstanceId)) {
    throw new Error(`invalid providerInstanceId "${providerInstanceId}"`);
  }
  if (!existsSync(filePath)) return { version: HEALTH_VERSION, degraded: {}, cleared: [] };
  return withHealthLock(filePath, (target) => {
    const raw = readRawHealth(target);
    if (all) {
      const cleared = Object.keys(raw.state.degraded).sort();
      if (raw.exists) writeHealthAtomic(target, emptyState());
      return { version: HEALTH_VERSION, degraded: {}, cleared };
    }
    const { state, pruned } = pruneExpired(raw.state, now);
    const had = Object.hasOwn(state.degraded, providerInstanceId);
    if (had) delete state.degraded[providerInstanceId];
    if (raw.exists && (had || pruned.length > 0 || raw.corrupt)) writeHealthAtomic(target, state);
    return { version: HEALTH_VERSION, degraded: { ...state.degraded }, cleared: had ? [providerInstanceId] : [] };
  });
}

export function formatHookBlock(state, now = new Date()) {
  const { state: active } = pruneExpired(state, now);
  const ids = Object.keys(active.degraded).sort();
  if (!ids.length) return "";
  const lines = ids.map((id) => {
    const { reason, cooldownUntil } = active.degraded[id];
    return `- ${id}: ${reason} (until ${cooldownUntil})`;
  });
  return `Degraded providers (skip until reset):\n${lines.join("\n")}`;
}

const USAGE = [
  "usage:",
  "  provider-health.mjs status [--json] [--hook] [--file <path>]",
  "  provider-health.mjs mark <providerInstanceId[/modelOrFamily]> --reason <text> [--minutes <N> | --until <ISO8601>] [--file <path>]",
  "  provider-health.mjs clear <providerInstanceId[/modelOrFamily]> [--file <path>]",
  "  provider-health.mjs clear --all [--file <path>]",
].join("\n");

export function runCli(argv, { env = process.env, home = homedir(), now = new Date() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: { type: "string" },
        reason: { type: "string" },
        minutes: { type: "string" },
        until: { type: "string" },
        all: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        hook: { type: "boolean", default: false },
      },
    });
  } catch (err) {
    return { status: 2, stdout: "", stderr: `${err.message}\n${USAGE}\n` };
  }
  const { values, positionals } = parsed;
  const [command, target, ...extra] = positionals;
  const file = values.file ? resolve(values.file) : healthPath(env, home);

  try {
    if (command === "status") {
      if (
        target !== undefined ||
        (values.json && values.hook) ||
        values.reason !== undefined ||
        values.minutes !== undefined ||
        values.until !== undefined ||
        values.all
      ) {
        return { status: 2, stdout: "", stderr: `${USAGE}\n` };
      }
      const res = getStatus(file, { now, prune: !values.hook });
      if (values.hook) {
        const block = formatHookBlock(res, now);
        return { status: 0, stdout: block ? `${block}\n` : "", stderr: "" };
      }
      if (values.json) {
        return { status: 0, stdout: JSON.stringify({ version: res.version, degraded: res.degraded }, null, 2) + "\n", stderr: "" };
      }
      const block = formatHookBlock(res, now);
      return { status: 0, stdout: block ? `${block}\n` : "ok: no degraded providers\n", stderr: "" };
    }
    if (command === "mark") {
      if (
        !target ||
        extra.length ||
        !values.reason ||
        (values.minutes !== undefined && values.until !== undefined) ||
        values.all ||
        values.json ||
        values.hook
      ) {
        return { status: 2, stdout: "", stderr: `${USAGE}\n` };
      }
      const res = markProvider(file, target, {
        reason: values.reason,
        ...(values.until !== undefined ? { until: values.until } : { minutes: values.minutes ?? DEFAULT_COOLDOWN_MINUTES }),
        now,
      });
      return {
        status: 0,
        stdout: `marked ${target} degraded until ${res.entry.cooldownUntil}: ${res.entry.reason}\n`,
        stderr: "",
      };
    }
    if (command === "clear") {
      if (
        extra.length ||
        (values.all && target !== undefined) ||
        (!values.all && !target) ||
        values.reason !== undefined ||
        values.minutes !== undefined ||
        values.until !== undefined ||
        values.json ||
        values.hook
      ) {
        return { status: 2, stdout: "", stderr: `${USAGE}\n` };
      }
      const res = clearProvider(file, target, { all: values.all, now });
      const msg = values.all
        ? `cleared ${res.cleared.length} degraded provider${res.cleared.length === 1 ? "" : "s"}\n`
        : res.cleared.length
          ? `cleared ${target}\n`
          : `${target} was not marked degraded\n`;
      return { status: 0, stdout: msg, stderr: "" };
    }
    return { status: 2, stdout: "", stderr: `${USAGE}\n` };
  } catch (err) {
    return { status: 1, stdout: "", stderr: `provider-health: ${err.message}\n` };
  }
}

const invoked = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : null;
const selfPath = realpathSync(fileURLToPath(import.meta.url));
if (invoked === selfPath) {
  const { status, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exit(status);
}
