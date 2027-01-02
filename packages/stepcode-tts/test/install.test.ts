import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tempRoot = new URL("../.test-tmp/", import.meta.url).pathname;

async function fakeStep(t: TestContext, version: string) {
  await mkdir(tempRoot, { recursive: true });
  const root = await mkdtemp(join(tempRoot, "install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const versionLog = join(root, "version-args");
  const installLog = join(root, "install-args");
  await mkdir(bin);
  await writeFile(join(bin, "step"), `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' "$@" > "$STEP_TEST_VERSION_LOG"
  printf '%s\\n' "$STEP_TEST_VERSION"
  exit 0
fi
if [ "$1" = "install" ]; then
  printf '%s\\n' "$@" > "$STEP_TEST_INSTALL_LOG"
  exit 0
fi
exit 2
`, { mode: 0o755 });
  return {
    root,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      STEP_TEST_VERSION: version,
      STEP_TEST_VERSION_LOG: versionLog,
      STEP_TEST_INSTALL_LOG: installLog,
    },
    versionLog,
    installLog,
  };
}

test("install.sh forwards the absolute package path and extra arguments", async (t) => {
  const fake = await fakeStep(t, "0.3.1");
  const result = spawnSync("bash", [join(packageRoot, "install.sh"), "--no-approve", "value with spaces"], {
    cwd: fake.root,
    env: fake.env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(fake.versionLog, "utf8").trimEnd().split("\n"), ["--version"]);
  assert.deepEqual(readFileSync(fake.installLog, "utf8").trimEnd().split("\n"), [
    "install",
    packageRoot,
    "--no-approve",
    "value with spaces",
  ]);
});

test("install.sh rejects an unsupported version without invoking install", async (t) => {
  const fake = await fakeStep(t, "0.3.2");
  const result = spawnSync("bash", [join(packageRoot, "install.sh")], {
    cwd: fake.root,
    env: fake.env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "Step Code TTS requires Step Code 0.3.1. Found 0.3.2.\n");
  assert.equal(existsSync(fake.installLog), false);
});

test("install.sh rejects an unsupported version reported by the real Step CLI", () => {
  const result = spawnSync("bash", [join(packageRoot, "install.sh")], {
    env: { ...process.env, STEPCODE_VERSION_OVERRIDE: "9.9.9" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "Step Code TTS requires Step Code 0.3.1. Found 9.9.9.\n");
});
