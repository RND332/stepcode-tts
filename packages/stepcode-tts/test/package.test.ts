import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const tempRoot = new URL("../.test-tmp/", import.meta.url).pathname;

test("package manifest and source use the private pi-package contract", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  assert.equal(manifest.name, "@rnd332/stepcode-tts");
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, "module");
  assert.deepEqual(manifest.pi, { extensions: ["./src/index.ts"] });
  assert.equal(manifest.peerDependencies["@step-harness/coding-agent"], "0.84.4");
  assert.equal(manifest.engines.node, ">=22.19.0");
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.equal(existsSync(join(packageRoot, "src/index.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/commands.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/messages.ts")), true);
  const source = readFileSync(join(packageRoot, "src/index.ts"), "utf8");
  assert.equal(source.includes("export default function stepCodeTts"), true);
  assert.equal(source.includes("executeTtsCommand"), true);
  assert.equal(source.includes("footer(view)"), true);
  assert.equal(source.includes("VOICES"), false);
  assert.equal(source.includes("status.message"), false);
  assert.equal((source.match(/registerCommand\(/g) ?? []).length, 1);
  assert.equal(source.includes('registerCommand("tts"'), true);
  for (const event of ["message_start", "message_update", "message_end", "input", "session_before_switch", "session_before_fork", "session_before_tree", "session_tree", "session_before_compact", "session_compact", "session_compact_failed", "session_shutdown"]) {
    assert.equal(source.includes(`"${event}"`), true, event);
  }
  assert.equal(source.includes('pi.on("before_agent_start"'), true);
  assert.equal(source.includes("appendSkipTtsInstruction"), true);
  assert.match(source, /pi\.on\("input", wrap\(\(\) => \{ controller\.stop\("input"\); \}\)\);/);
  for (const api of ["ctx.ui.select", "ctx.ui.confirm", "ctx.ui.input", "ctx.ui.notify", "ui.setStatus"]) {
    assert.equal(source.includes(api), true, api);
  }
  for (const forbidden of ["console.", "process.stdout", "process.stderr", "registerTool", "registerFlag", "sessionManager.append", "sendMessage", "sendUserMessage"]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  for (const name of readdirSync(join(packageRoot, "src"))) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(join(packageRoot, "src", name), "utf8");
    assert.equal(/console\.|process\.(stdout|stderr)/.test(text), false, name);
    if (name !== "index.ts") assert.equal(text.includes("@step-harness/coding-agent"), false, name);
  }
});

test("real Step loader loads the disabled package and registers /tts without network access", async () => {
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "loader-"));
  try {
    const home = join(root, "home");
    const agent = join(root, "agent");
    const project = join(root, "project");
    await mkdir(home); await mkdir(agent); await mkdir(project);
    await writeFile(join(root, "config.toml"), `packages = [${JSON.stringify(packageRoot)}]\n[mcp_servers.steppage__steppage]\nenabled = false\n`);
    await writeFile(join(agent, "stepcode-tts.json"), '{"enabled":false}\n');
    const networkMarker = join(root, "network-called");
    const guard = join(root, "guard.ts");
    await writeFile(guard, `import { writeFileSync } from "node:fs";\nexport default function guard(): void {\n  globalThis.fetch = async () => { writeFileSync(${JSON.stringify(networkMarker)}, "called"); throw new Error("network disabled"); };\n}\n`);
    const result = spawnSync("step", ["-e", guard, "--mode", "rpc", "--no-session", "--no-tools"], {
      cwd: project,
      env: { ...process.env, HOME: home, STEP_CODING_AGENT_DIR: agent, STEPCODE_DISABLE_PI_SERVICES: "1", STEP_NO_LOCAL_LLM: "1" },
      input: '{"type":"get_state","id":1}\n{"type":"get_commands","id":2}\n',
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('"type":"extension_error"'), false, result.stdout);
    assert.equal(existsSync(networkMarker), false);
    const responses = result.stdout.split("\n").flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    const commands = responses.find((entry) => entry.type === "response" && entry.command === "get_commands");
    assert.equal(commands?.success, true, result.stdout);
    assert.equal(commands?.data?.commands?.some((entry: { name?: string; source?: string }) => entry.name === "tts" && entry.source === "extension"), true, result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real Step install command installs the package and registers /tts without network access", async () => {
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "install-"));
  try {
    const home = join(root, "home");
    const agent = join(root, "agent");
    const project = join(root, "project");
    await mkdir(home); await mkdir(agent); await mkdir(project);
    await writeFile(join(agent, "stepcode-tts.json"), '{"enabled":false}\n');
    const env = { ...process.env, HOME: home, STEP_CODING_AGENT_DIR: agent, STEPCODE_DISABLE_PI_SERVICES: "1", STEP_NO_LOCAL_LLM: "1" };
    const install = spawnSync("step", ["install", packageRoot, "--no-approve"], {
      cwd: project,
      env,
      input: "",
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(install.status, 0, install.stderr);

    const networkMarker = join(root, "network-called");
    const guard = join(root, "guard.ts");
    await writeFile(guard, `import { writeFileSync } from "node:fs";\nexport default function guard(): void {\n  globalThis.fetch = async () => { writeFileSync(${JSON.stringify(networkMarker)}, "called"); throw new Error("network disabled"); };\n}\n`);
    const result = spawnSync("step", ["-e", guard, "--mode", "rpc", "--no-session", "--no-tools"], {
      cwd: project,
      env,
      input: '{"type":"get_state","id":1}\n{"type":"get_commands","id":2}\n',
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('"type":"extension_error"'), false, result.stdout);
    assert.equal(existsSync(networkMarker), false);
    const responses = result.stdout.split("\n").flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    const commands = responses.find((entry) => entry.type === "response" && entry.command === "get_commands");
    assert.equal(commands?.success, true, result.stdout);
    assert.equal(commands?.data?.commands?.some((entry: { name?: string; source?: string }) => entry.name === "tts" && entry.source === "extension"), true, result.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
