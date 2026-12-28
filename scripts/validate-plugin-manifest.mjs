#!/usr/bin/env node
// Static validation of the AgentSmith plugin surface. No dependencies.
//
//   node scripts/validate-plugin-manifest.mjs [repoRoot]   # exit 1 on findings
//
// Optional manual check of a real install (not run by the tests). The repo ships
// no marketplace file, so make a throwaway one around a clean copy (bash):
//   tmp=$(mktemp -d) && mkdir -p "$tmp/mkt/.claude-plugin" "$tmp/mkt/agentsmith" "$tmp/cfg"
//   git archive HEAD | tar -x -C "$tmp/mkt/agentsmith"
//   echo '{"name":"local","owner":{"name":"local"},"plugins":[{"name":"agentsmith","source":"./agentsmith"}]}' \
//     > "$tmp/mkt/.claude-plugin/marketplace.json"
//   CLAUDE_CONFIG_DIR="$tmp/cfg" claude plugin marketplace add "$tmp/mkt"
//   CLAUDE_CONFIG_DIR="$tmp/cfg" claude plugin install agentsmith@local

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST = ".claude-plugin/plugin.json";
const PLUGIN_HOOKS = "hooks/hooks.json";
const MIRRORS = ["hooks.json", ".claude/settings.json"];
const PLUGIN_VAR = "${CLAUDE_PLUGIN_ROOT}";
const PROJECT_VAR = "$CLAUDE_PROJECT_DIR";

// What each MCP hook must cover, keyed by event and hook script. A matcher that
// names MCP tools and is not listed here is a finding, so add new ones here.
const MCP_HOOK_TARGETS = {
  "PreToolUse agentsmith-venom-cross-check.ps1": [["hydra", "any_tool", "prefix"]],
  "PostToolUse agentsmith-archivist.ps1": [
    ["pp_harness", "finalize_run", "exact"],
    ["eights", "evolution_commit", "exact"],
  ],
};
const NEGATIVE_TOOLS = [
  "mcp__eights__x",
  "mcp__pp_harness__start_run",
  "mcp__pp_harness__finalize_run_x",
  "xmcp__eights__evolution_commit",
];

/**
 * @param {string} repoRoot
 * @param {Record<string, string | null>} [overrides] repo-relative posix path to
 *   in-memory content (may be a new file), or null to treat the path as absent.
 * @returns {{kind: string, file: string, message: string}[]}
 */
export function validatePluginManifest(repoRoot, overrides = {}) {
  const findings = [];
  const add = (kind, file, message) => findings.push({ kind, file, message });
  try {
    runChecks(virtualRepo(repoRoot, overrides, add), add);
  } catch (err) {
    // Last resort: an unforeseen shape is reported, never thrown.
    add("validator-error", String(repoRoot), String(err?.message ?? err));
  }
  return findings;
}

function runChecks(repo, add) {
  const readJson = (file) => {
    const text = repo.read(file);
    if (text === null) return add("missing", file, "file not found");
    try {
      const value = JSON.parse(text);
      if (isObject(value)) return value;
      add("invalid-json", file, "top level is not an object");
    } catch (err) {
      add("invalid-json", file, err.message);
    }
    return undefined;
  };

  const manifest = readJson(MANIFEST);
  if (manifest) {
    const declared = checkDeclaredPaths(manifest, repo, add);
    checkCoverage(declared, repo, add);
  }

  const hookFiles = [PLUGIN_HOOKS, ...MIRRORS].map((file) => {
    const json = readJson(file);
    return { file, entries: json ? hookEntries(file, json, add) : null };
  });
  const [plugin, ...mirrors] = hookFiles;
  if (plugin.entries) checkPluginCommands(plugin.entries, repo, add);
  for (const { file, entries } of hookFiles) {
    if (entries) checkMatchers(file, entries, add);
  }
  checkAgentTools(repo, add);
  checkParity(plugin, mirrors, add);
}

// (a) every declared path exists
function checkDeclaredPaths(manifest, repo, add) {
  const declared = { agents: [], skills: [], commands: [], hooks: [] };
  for (const key of ["agents", "skills", "commands", "hooks", "outputStyles", "mcpServers", "lspServers"]) {
    if (manifest[key] === undefined) continue;
    for (const entry of [manifest[key]].flat()) {
      if (typeof entry !== "string" || !entry.startsWith("./")) {
        add("manifest-shape", MANIFEST, `${key}: expected a "./" path, got ${JSON.stringify(entry)}`);
        continue;
      }
      const rel = path.posix.normalize(entry.slice(2)).replace(/\/$/, "");
      if (rel === ".." || rel.startsWith("../")) {
        add("manifest-shape", MANIFEST, `${key}: path leaves the plugin root: ${entry}`);
      } else if (!repo.exists(rel)) {
        add("declared-path-missing", MANIFEST, `${key}: ${entry} does not exist`);
      } else if (key === "agents" && !(rel.endsWith(".md") && repo.isFile(rel))) {
        add("manifest-shape", MANIFEST, `agents: must list .md files one by one, got ${entry}`);
      } else {
        declared[key]?.push(rel);
      }
    }
  }
  if (!declared.hooks.includes(PLUGIN_HOOKS)) {
    add("uncovered-hooks", MANIFEST, `hooks does not declare ./${PLUGIN_HOOKS}`);
  }
  return declared;
}

// (b) everything on disk is covered by a declared path
function checkCoverage(declared, repo, add) {
  const under = (file, roots) => roots.some((r) => r === "." || file === r || file.startsWith(`${r}/`));
  const scan = (dir, pick) => {
    if (!repo.exists(dir)) {
      add("missing", dir, "directory not found");
      return [];
    }
    const found = repo.list(dir).flatMap(pick);
    if (found.length === 0) add("empty-scan", dir, "nothing to check");
    return found;
  };
  const markdown = (dir) => (name) => (name.endsWith(".md") ? [`${dir}/${name}`] : []);

  for (const file of scan(".claude/agents", markdown(".claude/agents"))) {
    if (!declared.agents.includes(file)) add("uncovered-agent", file, "not listed in plugin.json agents");
  }
  const skills = scan(".claude/skills", (name) =>
    repo.exists(`.claude/skills/${name}/SKILL.md`) ? [`.claude/skills/${name}`] : [],
  );
  for (const dir of skills) {
    if (!under(dir, declared.skills)) add("uncovered-skill", dir, "not covered by plugin.json skills");
  }
  for (const file of scan(".claude/commands/smith", markdown(".claude/commands/smith"))) {
    if (!under(file, declared.commands)) add("uncovered-command", file, "not covered by plugin.json commands");
  }
}

function hookEntries(file, json, add) {
  const entries = [];
  for (const [event, groups] of Object.entries(isObject(json.hooks) ? json.hooks : {})) {
    if (!Array.isArray(groups)) add("hook-malformed", file, `${event}: expected an array of matcher groups`);
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!Array.isArray(group?.hooks)) {
        add("hook-malformed", file, `${event}: group without a hooks array`);
        continue;
      }
      // An absent matcher is allowed. null marks a bad one: the command is still checked.
      let matcher = group.matcher === undefined ? "" : group.matcher;
      if (typeof matcher !== "string") {
        add("hook-malformed", file, `${event}: matcher is not a string: ${JSON.stringify(matcher)}`);
        matcher = null;
      }
      for (const hook of group.hooks) {
        if (typeof hook?.command !== "string") {
          add("hook-malformed", file, `${event}: hook without a command string`);
          continue;
        }
        entries.push({ event, matcher, hook });
      }
    }
  }
  if (entries.length === 0) add("empty-scan", file, "no hook entries");
  return entries;
}

// (c) plugin hook commands resolve from the plugin root only
function checkPluginCommands(entries, repo, add) {
  for (const { event, hook } of entries) {
    const { command } = hook;
    const report = (kind, detail) => add(kind, PLUGIN_HOOKS, `${event}: ${detail}: ${command}`);

    if (/CLAUDE_PROJECT_DIR/.test(command)) report("hook-project-dir", "uses CLAUDE_PROJECT_DIR");
    if (!command.includes(PLUGIN_VAR)) report("hook-missing-plugin-root", `does not use ${PLUGIN_VAR}`);

    const tokens = (command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ""));
    for (const token of tokens) {
      // Also inspect the value of -Flag=value and -Flag:value.
      const value = token.replace(/^-[A-Za-z]+[=:]/, "");
      if (/^([A-Za-z]:|[\\/]|~|%\w+%|\$HOME\b|\$env:|\$\{HOME\})/.test(value)) {
        report("hook-machine-path", `machine path ${value}`);
      } else if (value.startsWith(`${PLUGIN_VAR}/`)) {
        const script = value.slice(PLUGIN_VAR.length + 1);
        if (script.split(/[\\/]/).includes("..")) report("hook-relative-path", `path leaves the plugin root`);
        else if (!repo.isFile(script)) report("hook-missing-script", `no such script ${script}`);
      } else if (/[\\/]|\.(ps1|psm1|sh|mjs|cjs|js|ts|py|cmd|bat|exe)$/i.test(value)) {
        if (!value.includes(PROJECT_VAR)) report("hook-relative-path", `relative path ${value}`);
      }
    }
  }
}

// (d) MCP matchers accept the direct, gateway and plugin tool names
function checkMatchers(file, entries, add) {
  const seen = new Set();
  for (const { event, matcher, hook } of entries) {
    const script = /([^/\\"'\s]+\.ps1)/.exec(hook.command)?.[1];
    const key = `${event} ${script}`;
    const targets = MCP_HOOK_TARGETS[key];
    if (matcher === null) {
      seen.add(key); // already reported as hook-malformed
      continue;
    }
    if (!targets) {
      if (matcher.includes("mcp__")) add("matcher-unknown", file, `${key}: no expected tools listed for ${matcher}`);
      continue;
    }
    seen.add(key);

    let regex;
    try {
      regex = new RegExp(matcher);
    } catch (err) {
      add("matcher-invalid", file, `${key}: ${err.message}`);
      continue;
    }
    const fullMatch = (name) => regex.exec(name)?.[0] === name;
    const rejected = [...NEGATIVE_TOOLS];
    for (const [server, tool, mode] of targets) {
      const tail = `${server}__${tool}`;
      const forms = {
        direct: `mcp__${tail}`,
        gateway: `mcp__hydra_gateway__${tail}`,
        plugin: `mcp__plugin_hydra_hydra_gateway__${tail}`,
      };
      for (const [form, name] of Object.entries(forms)) {
        if (!fullMatch(name)) add(`matcher-missing-${form}`, file, `${key}: does not match ${name}`);
        rejected.push(`x${name}`);
        if (mode === "exact") rejected.push(`${name}_x`);
      }
    }
    for (const name of rejected) {
      if (regex.test(name)) add("matcher-overbroad", file, `${key}: matches ${name}`);
    }
  }
  for (const key of Object.keys(MCP_HOOK_TARGETS)) {
    if (!seen.has(key)) add("matcher-missing-hook", file, `no hook entry for ${key}`);
  }
}

// (e) every agent lists its tools, and a gateway-form one has its plugin-form twin
function checkAgentTools(repo, add) {
  const dir = ".claude/agents";
  for (const name of repo.list(dir).filter((n) => n.endsWith(".md"))) {
    const file = `${dir}/${name}`;
    const tools = frontmatterTools(repo.read(file) ?? "");
    if (tools === null) {
      add("agent-frontmatter", file, "no frontmatter block");
      continue;
    }
    if (tools.length === 0) add("agent-no-tools", file, "no tools listed in frontmatter");
    for (const tool of tools) {
      const tail = /^mcp__hydra_gateway(__.*)?$/.exec(tool);
      if (!tail) continue;
      const twin = new RegExp(`^mcp__plugin_[A-Za-z0-9_-]+_hydra_gateway${escapeRegex(tail[1] ?? "")}$`);
      if (!tools.some((t) => twin.test(t))) add("agent-tool-unpaired", file, `${tool} has no plugin-form twin`);
    }
  }
}

// Handles "tools: a, b", "tools: [a, b]" and a "- a" block list.
function frontmatterTools(text) {
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (front === undefined) return null;
  const block = /^tools:(.*(?:\r?\n(?:[ \t]+.*|-.*))*)/m.exec(front)?.[1] ?? "";
  return block
    .split(/[,\r\n]/)
    .map((t) => t.replace(/\s#.*$/, "").trim().replace(/^-\s+/, "").replace(/^[[\s"']+|[\]\s"']+$/g, ""))
    .filter(Boolean);
}

// (f) the three hook files differ only in the root variable
function checkParity(plugin, mirrors, add) {
  const tuples = (entries, rootVar) =>
    entries.map(({ event, matcher, hook }) =>
      JSON.stringify([event, matcher, { ...hook, command: hook.command.split(rootVar).join("<ROOT>") }]),
    );
  if (!plugin.entries) return;
  const source = tuples(plugin.entries, PLUGIN_VAR);
  for (const { file, entries } of mirrors) {
    if (!entries) continue;
    const extra = tuples(entries, PROJECT_VAR);
    for (const tuple of source) {
      const at = extra.indexOf(tuple);
      if (at === -1) add("hook-parity", file, `lacks ${tuple} from ${PLUGIN_HOOKS}`);
      else extra.splice(at, 1);
    }
    for (const tuple of extra) add("hook-parity", file, `has ${tuple} which ${PLUGIN_HOOKS} does not`);
  }
}

// Disk plus overrides. Path lookups are case-sensitive on every platform.
function virtualRepo(repoRoot, overrides, add) {
  const abs = (rel) => path.join(repoRoot, rel);
  const reported = new Set();
  // A filesystem failure becomes one finding per path, and `fallback` is used.
  const guard = (rel, fallback, fn) => {
    try {
      return fn();
    } catch (err) {
      if (!reported.has(rel)) add("read-error", rel, err.message);
      reported.add(rel);
      return fallback;
    }
  };
  const isDir = (rel) => guard(rel, false, () => statSync(abs(rel)).isDirectory());
  const readNames = (rel) => guard(rel, [], () => readdirSync(abs(rel)));
  const removed = (rel) =>
    Object.entries(overrides).some(([k, v]) => v === null && (rel === k || rel.startsWith(`${k}/`)));
  const added = Object.keys(overrides).filter((k) => overrides[k] !== null);

  const onDisk = (rel) => {
    let dir = ".";
    for (const part of rel.split("/").filter((p) => p && p !== ".")) {
      if (!existsSync(abs(dir)) || !isDir(dir) || !readNames(dir).includes(part)) return false;
      dir = path.posix.join(dir, part);
    }
    return existsSync(abs(dir));
  };
  const exists = (rel) =>
    !removed(rel) && (added.some((k) => k === rel || k.startsWith(`${rel}/`)) || onDisk(rel));
  const isFile = (rel) =>
    exists(rel) && (added.includes(rel) || (onDisk(rel) && guard(rel, false, () => statSync(abs(rel)).isFile())));

  return {
    exists,
    isFile,
    read: (rel) =>
      isFile(rel) ? (overrides[rel] ?? guard(rel, null, () => readFileSync(abs(rel), "utf8"))) : null,
    list: (rel) => {
      if (!exists(rel)) return [];
      const names = new Set(onDisk(rel) && isDir(rel) ? readNames(rel) : []);
      for (const key of added) {
        if (key.startsWith(`${rel}/`)) names.add(key.slice(rel.length + 1).split("/")[0]);
      }
      return [...names].filter((n) => exists(`${rel}/${n}`)).sort();
    },
  };
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const findings = validatePluginManifest(root);
  for (const f of findings) console.error(`[${f.kind}] ${f.file}: ${f.message}`);
  if (findings.length === 0) console.log(`plugin manifest OK: ${root}`);
  else console.error(`${findings.length} finding(s) in ${root}`);
  process.exitCode = findings.length === 0 ? 0 : 1;
}
