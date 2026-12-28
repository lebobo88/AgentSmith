import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error -- ANTI-PATTERN-OK: plain .mjs script has no type declarations
import { validatePluginManifest } from "../../scripts/validate-plugin-manifest.mjs";

// Lets one test make a chosen fs call fail; every other call goes to the real fs.
const fsFailure = vi.hoisted(() => ({ fn: "", suffix: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const failing = (name: "readFileSync" | "readdirSync" | "statSync") =>
    (...args: any[]) => {
      if (fsFailure.fn === name && String(args[0]).replaceAll("\\", "/").endsWith(fsFailure.suffix)) {
        throw new Error(`EACCES: simulated ${name}`);
      }
      return (actual[name] as (...a: any[]) => any)(...args);
    };
  return {
    ...actual,
    readFileSync: failing("readFileSync"),
    readdirSync: failing("readdirSync"),
    statSync: failing("statSync"),
  };
});

type Overrides = Record<string, string | null>;
interface Finding {
  kind: string;
  file: string;
  message: string;
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "validate-plugin-manifest.mjs");
const MANIFEST = ".claude-plugin/plugin.json";
const PLUGIN_HOOKS = "hooks/hooks.json";
const ROOT_HOOKS = "hooks.json";
const SETTINGS = ".claude/settings.json";
const AGENT = ".claude/agents/smith-inspector.md";

const run = (overrides?: Overrides): Finding[] => validatePluginManifest(ROOT, overrides);
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");

/** In-memory copy of `rel` with one literal replacement. Fails if it is a no-op. */
function replaced(rel: string, from: string, to: string): Overrides {
  const before = read(rel);
  expect(before, `${rel} must contain ${from}`).toContain(from);
  return { [rel]: before.replace(from, () => to) };
}

/** In-memory copy of a JSON file after `edit`. */
function edited(rel: string, edit: (json: any) => void): Overrides {
  const json = JSON.parse(read(rel));
  const before = JSON.stringify(json);
  edit(json);
  expect(JSON.stringify(json), `edit of ${rel} must change it`).not.toBe(before);
  return { [rel]: JSON.stringify(json) };
}

const DOCTOR = "pwsh -NoProfile -File \"${CLAUDE_PLUGIN_ROOT}/.claude/hooks/agentsmith-doctor.ps1\"";
const pluginCommand = (command: string): Overrides =>
  edited(PLUGIN_HOOKS, (j) => {
    j.hooks.SessionStart[0].hooks[0].command = command;
  });
const archivistMatcher = (rel: string, from: string, to: string): Overrides =>
  edited(rel, (j) => {
    const group = j.hooks.PostToolUse[0];
    group.matcher = group.matcher.replace(from, to);
  });

const MUTATIONS: [name: string, kind: string, overrides: () => Overrides][] = [
  // (a) declared paths
  ["removed manifest entry (commands)", "uncovered-command", () => edited(MANIFEST, (j) => delete j.commands)],
  ["removed manifest entry (skills)", "uncovered-skill", () => edited(MANIFEST, (j) => delete j.skills)],
  ["removed manifest entry (one agent)", "uncovered-agent", () => edited(MANIFEST, (j) => j.agents.pop())],
  ["removed manifest entry (hooks)", "uncovered-hooks", () => edited(MANIFEST, (j) => delete j.hooks)],
  ["declared path that does not exist", "declared-path-missing", () =>
    edited(MANIFEST, (j) => j.agents.push("./.claude/agents/nobody.md"))],
  ["agents declared as a directory", "manifest-shape", () =>
    edited(MANIFEST, (j) => (j.agents = ["./.claude/agents/"]))],
  // (b) coverage and non-vacuity
  ["new on-disk agent not listed", "uncovered-agent", () => ({
    ".claude/agents/smith-new.md": "---\nname: smith-new\ntools: Read\n---\n",
  })],
  ["missing manifest", "missing", () => ({ [MANIFEST]: null })],
  ["missing agents dir", "missing", () => ({ ".claude/agents": null })],
  ["missing skills dir", "missing", () => ({ ".claude/skills": null })],
  ["missing commands dir", "missing", () => ({ ".claude/commands/smith": null })],
  ["missing mirror hook file", "missing", () => ({ [SETTINGS]: null })],
  ["mirror with no hook entries", "empty-scan", () => ({ [ROOT_HOOKS]: "{\"hooks\":{}}" })],
  // (c) plugin hook commands
  ["absolute script path", "hook-machine-path", () =>
    pluginCommand("pwsh -NoProfile -File \"C:/AiAppDeployments/AgentSmith/.claude/hooks/agentsmith-doctor.ps1\"")],
  ["POSIX absolute script path", "hook-machine-path", () =>
    pluginCommand("pwsh -NoProfile -File /home/u/agentsmith-doctor.ps1")],
  ["$CLAUDE_PROJECT_DIR in a plugin command", "hook-project-dir", () =>
    pluginCommand(DOCTOR.replace("${CLAUDE_PLUGIN_ROOT}", "$CLAUDE_PROJECT_DIR"))],
  ["relative script path", "hook-relative-path", () =>
    pluginCommand("pwsh -NoProfile -File .claude/hooks/agentsmith-doctor.ps1")],
  ["no plugin root", "hook-missing-plugin-root", () => pluginCommand("pwsh -NoProfile -Command exit")],
  ["script that does not exist", "hook-missing-script", () =>
    pluginCommand(DOCTOR.replace("doctor", "nobody"))],
  // (d) matchers
  ["matcher missing the plugin form", "matcher-missing-plugin", () =>
    archivistMatcher(PLUGIN_HOOKS, "|plugin_[A-Za-z0-9_-]+_hydra_gateway__", "")],
  ["matcher missing the gateway form", "matcher-missing-gateway", () =>
    archivistMatcher(PLUGIN_HOOKS, "hydra_gateway__|", "")],
  ["matcher missing the direct form", "matcher-missing-direct", () =>
    archivistMatcher(PLUGIN_HOOKS, "_hydra_gateway__)?", "_hydra_gateway__)")],
  ["plugin form dropped in a mirror only", "matcher-missing-plugin", () =>
    archivistMatcher(SETTINGS, "|plugin_[A-Za-z0-9_-]+_hydra_gateway__", "")],
  ["unanchored matcher", "matcher-overbroad", () =>
    edited(PLUGIN_HOOKS, (j) => {
      const group = j.hooks.PostToolUse[0];
      group.matcher = group.matcher.slice(1, -1);
    })],
  ["MCP matcher with no expected tools", "matcher-unknown", () =>
    edited(PLUGIN_HOOKS, (j) => (j.hooks.Stop[0].matcher = "mcp__eights__x"))],
  ["MCP hook removed", "matcher-missing-hook", () => edited(PLUGIN_HOOKS, (j) => delete j.hooks.PostToolUse)],
  // malformed hook files must be findings, not throws
  ["numeric matcher", "hook-malformed", () =>
    edited(PLUGIN_HOOKS, (j) => (j.hooks.PostToolUse[0].matcher = 42))],
  ["object matcher", "hook-malformed", () =>
    edited(PLUGIN_HOOKS, (j) => (j.hooks.PostToolUse[0].matcher = { tool: "Write" }))],
  // A group with no expected tools takes a different path, which used to throw.
  ["numeric matcher on an unlisted hook", "hook-malformed", () =>
    edited(PLUGIN_HOOKS, (j) => (j.hooks.Stop[0].matcher = 42))],
  ["object matcher on an unlisted hook", "hook-malformed", () =>
    edited(PLUGIN_HOOKS, (j) => (j.hooks.Stop[0].matcher = { tool: "Write" }))],
  ["object matcher in a mirror","hook-malformed", () =>
    edited(SETTINGS, (j) => (j.hooks.Stop[0].matcher = {}))],
  ["null matcher", "hook-malformed", () => edited(ROOT_HOOKS, (j) => (j.hooks.Stop[0].matcher = null))],
  ["event that is not an array", "hook-malformed", () => edited(PLUGIN_HOOKS, (j) => (j.hooks.Stop = 1))],
  ["group without a hooks array", "hook-malformed", () =>
    edited(PLUGIN_HOOKS, (j) => delete j.hooks.Stop[0].hooks)],
  ["agent without a tools line", "agent-no-tools", () => ({
    [AGENT]: "---\nname: smith-inspector\nmodel: sonnet\n---\n",
  })],
  // (e) agent tools
  ["gateway-only agent tool", "agent-tool-unpaired", () =>
    replaced(AGENT, "tools: Read,", "tools: Read, mcp__hydra_gateway__eights__policy_evaluate,")],
  ["gateway-only agent tool in a block list", "agent-tool-unpaired", () => ({
    [AGENT]: "---\nname: smith-inspector\ntools:\n  - Read\n  - mcp__hydra_gateway__eights__policy_evaluate\n---\n",
  })],
  // (f) parity
  ["changed interpreter flag in a mirror", "hook-parity", () =>
    replaced(ROOT_HOOKS, "-NoProfile", "-NoLogo")],
  ["changed script dir in a mirror", "hook-parity", () =>
    replaced(SETTINGS, "/.claude/hooks/", "/.claude/other/")],
  ["changed interpreter in a mirror", "hook-parity", () => replaced(SETTINGS, "pwsh ", "powershell ")],
  ["plugin root variable in a mirror", "hook-parity", () =>
    replaced(ROOT_HOOKS, "$CLAUDE_PROJECT_DIR/.claude", "${CLAUDE_PLUGIN_ROOT}/.claude")],
  ["changed event in a mirror", "hook-parity", () => replaced(ROOT_HOOKS, "\"Stop\"", "\"SubagentStop\"")],
  ["extra hook in a mirror", "hook-parity", () =>
    edited(SETTINGS, (j) => j.hooks.Stop.push(j.hooks.Stop[0]))],
];

describe("plugin manifest", () => {
  it("has no findings on the real repo", () => {
    expect(run()).toEqual([]);
  });

  it.each(MUTATIONS)("mutation: %s yields %s", (_name, kind, overrides) => {
    expect(run(overrides()).map((f) => f.kind)).toContain(kind);
  });

  it.each([
    ["readFileSync", PLUGIN_HOOKS],
    ["readdirSync", ".claude/agents"],
    ["statSync", ".claude/skills"],
  ])("reports a %s failure on %s as a read-error finding", (fn, rel) => {
    Object.assign(fsFailure, { fn, suffix: rel });
    try {
      expect(run()).toContainEqual({ kind: "read-error", file: rel, message: `EACCES: simulated ${fn}` });
    } finally {
      fsFailure.fn = "";
    }
  });

  it("accepts a gateway agent tool that has its plugin-form twin", () => {
    const tools =
      "tools: Read, mcp__hydra_gateway__eights__policy_evaluate, mcp__plugin_hydra_hydra_gateway__eights__policy_evaluate,";
    expect(run(replaced(AGENT, "tools: Read,", tools))).toEqual([]);
  });

  it("CLI exits 0 on the repo", () => {
    const res = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect(res.stdout).toContain("plugin manifest OK");
    expect(res.status).toBe(0);
  });

  it("CLI exits non-zero on findings", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "smith-manifest-"));
    try {
      const res = spawnSync(process.execPath, [SCRIPT, empty], { encoding: "utf8" });
      expect(res.stderr).toContain("[missing] .claude-plugin/plugin.json");
      expect(res.status).toBe(1);
    } finally {
      rmSync(empty, { recursive: true });
    }
  });
});

/** A real executable anywhere on PATH wins over a .cmd shim. */
function findOnPath(command: string): string | undefined {
  const dirs = (process.env["PATH"] ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
  const names = process.platform === "win32" ? [`${command}.exe`, `${command}.cmd`] : [command];
  return names.flatMap((name) => dirs.map((dir) => path.join(dir, name))).find((c) => existsSync(c));
}

interface Spawn {
  file: string;
  args: string[];
  cwd?: string;
}

/** How to spawn `exe` with `args` without ever building a shell command string. */
function spawnPlan(exe: string, args: string[]): Spawn {
  if (!/\.cmd$/i.test(exe)) return { file: exe, args };
  // cmd.exe re-parses its command line, so refuse anything it could expand or split on.
  const unsafe = [exe, ...args].find((a) => /[%^&|<>"]/.test(a));
  if (unsafe !== undefined) throw new Error(`refusing to pass to cmd.exe: ${unsafe}`);
  // The shim runs by relative name from its own dir: with /s, a quoted shim path
  // followed by a quoted argument would lose the wrong quotes.
  return { file: "cmd.exe", args: ["/d", "/s", "/c", `.\\${path.basename(exe)}`, ...args], cwd: path.dirname(exe) };
}

function spawnPlanned({ file, args, cwd }: Spawn) {
  return spawnSync(file, args, { cwd, encoding: "utf8", shell: false, timeout: 60_000 });
}

describe("spawning a .cmd shim", () => {
  const shim = path.join(tmpdir(), "bin", "claude.cmd");

  it.each(["%", "^", "&", "|", "<", ">", "\""])("rejects a path containing %s", (char) => {
    expect(() => spawnPlan(shim, ["plugin", "validate", `C:\\repo${char}TEMP`])).toThrow("refusing");
  });

  it("rejects a shim path containing %", () => {
    expect(() => spawnPlan(path.join(tmpdir(), "%TEMP%", "claude.cmd"), ["plugin"])).toThrow("refusing");
  });

  it("passes a safe path as its own argument", () => {
    const repo = path.join(tmpdir(), "my repo");
    expect(spawnPlan(shim, ["plugin", "validate", repo])).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", ".\\claude.cmd", "plugin", "validate", repo],
      cwd: path.dirname(shim),
    });
  });

  it.runIf(process.platform === "win32")("runs a real shim with spaces in both paths", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smith shim "));
    try {
      writeFileSync(path.join(dir, "claude.cmd"), "@echo off\r\necho [%~1][%~2][%~3]\r\n");
      const res = spawnPlanned(spawnPlan(path.join(dir, "claude.cmd"), ["plugin", "validate", "C:\\a b\\repo"]));
      expect(res.stdout.trim()).toBe("[plugin][validate][C:\\a b\\repo]");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

const claude = findOnPath("claude");

describe("claude plugin validate", () => {
  it.skipIf(!claude)(
    "exits 0 on the repo root (skipped when `claude` is not on PATH)",
    () => {
      const res = spawnPlanned(spawnPlan(claude!, ["plugin", "validate", path.resolve(ROOT)]));
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    },
    90_000,
  );
});
