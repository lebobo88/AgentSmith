import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

type Stat = (file: string) => { isFile(): boolean };

/**
 * The claude executable named by CLAUDE_BIN, if it is an absolute path to a
 * regular file. On Windows only drive-letter paths count, which rules out UNC,
 * device, root-relative and drive-relative forms.
 */
function resolveClaudeBin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, stat: Stat): string | undefined {
  const file = env["CLAUDE_BIN"];
  if (!file || file.startsWith("\\\\")) return undefined;
  const absolute = platform === "win32" ? /^[A-Za-z]:[\\/]/.test(file) : path.posix.isAbsolute(file);
  if (!absolute) return undefined;
  try {
    return stat(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/** The executable runs directly, with each argument passed separately. */
function spawnPlan(exe: string, args: string[]) {
  return { file: exe, args, shell: false as const };
}

describe("CLAUDE_BIN resolver", () => {
  // Says every path is a regular file, so only the path check can reject.
  const anyFile: Stat = () => ({ isFile: () => true });

  it.each(["win32", "linux"] as const)("resolves nothing on %s when CLAUDE_BIN is unset or empty", (platform) => {
    expect(resolveClaudeBin({}, platform, anyFile)).toBeUndefined();
    expect(resolveClaudeBin({ CLAUDE_BIN: "" }, platform, anyFile)).toBeUndefined();
  });

  it.each([
    ["relative", "bin\\claude.exe"],
    ["dot-relative", ".\\claude.exe"],
    ["root-relative", "\\bin\\claude.exe"],
    ["root-relative with a forward slash", "/bin/claude.exe"],
    ["drive-relative", "C:bin\\claude.exe"],
    ["UNC", "\\\\server\\share\\claude.exe"],
    ["forward-slash UNC", "//server/share/claude.exe"],
    ["\\\\?\\ device", "\\\\?\\C:\\bin\\claude.exe"],
    ["drive-relative \\\\?\\ device", "\\\\?\\C:bin\\claude.exe"],
    ["\\\\.\\ device", "\\\\.\\C:\\bin\\claude.exe"],
  ])("rejects a %s path on win32", (_form, file) => {
    expect(resolveClaudeBin({ CLAUDE_BIN: file }, "win32", anyFile)).toBeUndefined();
  });

  it.each(["claude", "./claude", "bin/claude", "\\\\server\\share\\claude", "C:\\bin\\claude.exe"])(
    "rejects %s elsewhere",
    (file) => {
      expect(resolveClaudeBin({ CLAUDE_BIN: file }, "linux", anyFile)).toBeUndefined();
    },
  );

  it.each([
    ["win32", "C:\\tools\\claude.exe"],
    ["win32", "d:/tools/claude.exe"],
    ["linux", "/usr/local/bin/claude"],
  ] as const)("resolves an absolute file on %s: %s", (platform, file) => {
    expect(resolveClaudeBin({ CLAUDE_BIN: file }, platform, anyFile)).toBe(file);
  });

  it("resolves an existing file but not a directory or a missing path", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smith claude "));
    try {
      const exe = path.join(dir, "claude.exe");
      writeFileSync(exe, "");
      const resolve = (file: string) => resolveClaudeBin({ CLAUDE_BIN: file }, process.platform, statSync);
      expect(resolve(exe)).toBe(exe);
      expect(resolve(dir)).toBeUndefined();
      expect(resolve(path.join(dir, "nobody.exe"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("passes each argument separately, without a shell", () => {
    const args = ["plugin", "validate", "C:\\a & b\\%TEMP%"];
    expect(spawnPlan("/usr/bin/claude", args)).toEqual({ file: "/usr/bin/claude", args, shell: false });
  });
});

const claude = resolveClaudeBin(process.env, process.platform, statSync);

describe("claude plugin validate", () => {
  it.skipIf(!claude)(
    claude ? "exits 0 on the repo root" : "skipped: CLAUDE_BIN is not the absolute path of an existing file",
    () => {
      const { file, args, shell } = spawnPlan(claude!, ["plugin", "validate", path.resolve(ROOT)]);
      const res = spawnSync(file, args, { encoding: "utf8", shell, timeout: 60_000 });
      expect(res.status, `${res.error ?? ""}\n${res.stdout}\n${res.stderr}`).toBe(0);
    },
    90_000,
  );
});
