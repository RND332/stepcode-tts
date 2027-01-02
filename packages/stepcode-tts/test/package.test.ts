import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const tempRoot = new URL("../.test-tmp/", import.meta.url).pathname;

test("package manifest and source use the private pi-package contract", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  assert.equal(manifest.name, "@rnd332/stepcode-tts");
  assert.equal(manifest.version, "0.1.3");
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, "module");
  assert.deepEqual(manifest.keywords, ["pi-package"]);
  assert.deepEqual(manifest.pi, { extensions: ["./src/index.ts"] });
  assert.equal(manifest.peerDependencies["@step-harness/coding-agent"], "*");
  assert.deepEqual(manifest.devDependencies, {
    "@types/node": "^22.19.0",
    typescript: "^5.9.3",
  });
  assert.deepEqual(manifest.files, ["src", "README.md", "install.sh"]);
  assert.equal(manifest.engines.node, ">=22.19.0");
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.deepEqual(manifest.scripts, {
    typecheck: "tsc --noEmit",
    test: "node --test --test-concurrency=1 test/*.test.ts",
    check: "npm run typecheck && npm test",
    "check:package": "node --test --test-concurrency=1 test/package.test.ts",
    smoke: "node --test --test-concurrency=1 test/package.test.ts",
  });
  assert.equal(existsSync(join(packageRoot, "README.md")), true);
  assert.equal(existsSync(join(packageRoot, "step.plugin.json")), false);
  assert.equal(existsSync(join(packageRoot, "src/index.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/register.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/host.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/host-adapter.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/commands.ts")), true);
  assert.equal(existsSync(join(packageRoot, "src/compatibility.ts")), true);
  assert.equal(existsSync(join(packageRoot, "install.sh")), true);
  assert.notEqual(statSync(join(packageRoot, "install.sh")).mode & 0o111, 0);
  assert.equal(existsSync(join(packageRoot, "src/messages.ts")), true);
  assert.equal(existsSync(join(packageRoot, "tsconfig.json")), true);
  assert.equal(existsSync(join(packageRoot, "types/step-host.d.ts")), true);

  const index = readFileSync(join(packageRoot, "src/index.ts"), "utf8");
  assert.equal(index.includes("export default function stepCodeTts"), true);
  assert.equal(index.includes("STEPCODE_VERSION"), true);
  assert.equal(index.includes("assertSupportedStepCodeVersion(STEPCODE_VERSION.value);"), true);
  assert.ok(index.indexOf("assertSupportedStepCodeVersion(STEPCODE_VERSION.value);") < index.indexOf("registerStepCodeTts(pi);"));
  assert.equal(index.includes("registerStepCodeTts(pi)"), true);
  for (const forbidden of ["registerCommand", "pi.on(", "executeTtsCommand", "createController", "footer", "VOICES", "status.message"]) {
    assert.equal(index.includes(forbidden), false, forbidden);
  }

  const register = readFileSync(join(packageRoot, "src/register.ts"), "utf8");
  assert.equal(register.includes("createController"), true);
  assert.equal(register.includes("createTtsHostModule"), true);
  assert.equal(register.includes("getAgentDir"), false);
  assert.equal(register.includes("executeTtsCommand"), true);
  assert.equal((register.match(/registerCommand\(/g) ?? []).length, 1);
  assert.equal(register.includes('registerCommand("tts"'), true);
  for (const event of ["message_start", "message_update", "message_end", "input", "session_tree", "session_compact", "session_shutdown"]) {
    assert.equal(register.includes(`"${event}"`), true, event);
  }
  for (const event of ["session_before_switch", "session_before_fork", "session_before_tree", "session_before_compact", "session_compact_failed"]) {
    assert.equal(register.includes(`"${event}"`), false, event);
  }
  assert.equal(register.includes('pi.on("before_agent_start"'), true);
  assert.equal(register.includes("appendSkipTtsInstruction"), true);
  assert.match(register, /ctx\.mode === "tui" && settings\.snapshot\(\)\.enabled/);
  assert.match(register, /pi\.on\("input", wrap\(\(\) => \{ controller\.stop\("input"\); \}\)\);/);
  for (const api of ["host.transformMarkdown", "host.attach", "host.commandUi", "host.updateTranscript", "host.clearHighlighter", "host.clearTranscript", "host.render", "host.notify"]) {
    assert.equal(register.includes(api), true, api);
  }

  const host = readFileSync(join(packageRoot, "src/host.ts"), "utf8");
  assert.equal(host.includes("getAgentDir"), true);
  assert.equal(host.includes("createSettingsStore"), true);
  assert.equal(host.includes("createHostAdapter"), true);
  const hostAdapter = readFileSync(join(packageRoot, "src/host-adapter.ts"), "utf8");
  for (const api of ["createSpeechHighlighter", "SPEECH_MARKER", "footer(view)", "ctx.ui.theme", "ctx.ui.getTheme", "ctx.ui.setTheme", "ctx.ui.select", "ctx.ui.confirm", "ctx.ui.input", "ctx.ui.notify", "ui.setStatus"]) {
    assert.equal(hostAdapter.includes(api), true, api);
  }
  for (const source of [register, host, hostAdapter]) {
    for (const forbidden of ["console.", "process.stdout", "process.stderr", "registerTool", "registerFlag", "sessionManager.append", "sendMessage", "sendUserMessage"]) {
      assert.equal(source.includes(forbidden), false, forbidden);
    }
  }
  for (const name of readdirSync(join(packageRoot, "src"))) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(join(packageRoot, "src", name), "utf8");
    assert.equal(/console\.|process\.(stdout|stderr)/.test(text), false, name);
    if (!["index.ts", "register.ts", "host.ts", "host-adapter.ts"].includes(name)) {
      assert.equal(text.includes("@step-harness/coding-agent"), false, name);
    }
  }
});

test("npm pack dry-run includes only runtime package files", () => {
  const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: packageRoot,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  const packed = JSON.parse(result.stdout);
  const paths = packed[0].files.map((file: { path: string }) => file.path);
  assert.equal(paths.includes("package.json"), true);
  assert.equal(paths.includes("README.md"), true);
  assert.equal(paths.includes("src/index.ts"), true);
  assert.equal(paths.includes("src/register.ts"), true);
  assert.equal(paths.includes("src/host.ts"), true);
  assert.equal(paths.includes("src/host-adapter.ts"), true);
  assert.equal(paths.includes("src/compatibility.ts"), true);
  assert.equal(paths.includes("install.sh"), true);
  assert.equal(paths.includes("step.plugin.json"), false);
  assert.equal(paths.some((path: string) => path.startsWith("test/") || path.startsWith(".test-tmp/")), false);
  for (const path of paths) {
    assert.equal(path === "package.json" || path === "README.md" || path === "install.sh" || path.startsWith("src/"), true, path);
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

test("real Step loader reports the compatibility error and does not register /tts for an unsupported version", async () => {
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "loader-version-"));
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
      env: {
        ...process.env,
        HOME: home,
        STEP_CODING_AGENT_DIR: agent,
        STEPCODE_DISABLE_PI_SERVICES: "1",
        STEPCODE_VERSION_OVERRIDE: "9.9.9",
        STEP_NO_LOCAL_LLM: "1",
      },
      input: '{"type":"get_state","id":1}\n{"type":"get_commands","id":2}\n',
      encoding: "utf8",
      timeout: 30000,
    });
    const message = "Step Code TTS requires Step Code 0.3.1. Found 9.9.9.";
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.includes(message), true, result.stderr);
    assert.equal(result.stdout.includes("tts"), false, result.stdout);
    assert.equal(existsSync(networkMarker), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real install wrapper installs the package and registers /tts without network access", async () => {
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "install-"));
  try {
    const home = join(root, "home");
    const agent = join(root, "agent");
    const project = join(root, "project");
    await mkdir(home); await mkdir(agent); await mkdir(project);
    await writeFile(join(root, "config.toml"), "[mcp_servers.steppage__steppage]\nenabled = false\n");
    await writeFile(join(agent, "stepcode-tts.json"), '{"enabled":false}\n');
    const env = { ...process.env, HOME: home, STEP_CODING_AGENT_DIR: agent, STEPCODE_DISABLE_PI_SERVICES: "1", STEP_NO_LOCAL_LLM: "1" };
    const install = spawnSync("bash", ["install.sh", "--no-approve"], {
      cwd: packageRoot,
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
