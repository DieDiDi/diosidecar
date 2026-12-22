import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ensurePiCanvasLauncher, openCodeCanvasConfig, preparePiCanvasProcess } from "../../agent/main/agent-mcp-config.ts";

const command = "/usr/local/bin/node";
const builtServer = "/Applications/DioSidecar.app/Contents/Resources/app.asar.unpacked/agent/dist/mcp-server.mjs";

async function workspace(t, previous) {
  const cwd = await mkdtemp(join(tmpdir(), "dio-mcp-config-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, ".pi", "mcp.json");
  if (previous !== undefined) {
    await mkdir(dirname(path));
    await writeFile(path, JSON.stringify(previous));
  }
  return { cwd, path };
}

test("new Pi workspaces get a credential-free launcher even when chats start together", async t => {
  const { cwd, path } = await workspace(t);
  await Promise.all([1, 2, 3].map(() => ensurePiCanvasLauncher(cwd, command, builtServer)));
  const { mcpServers } = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(mcpServers["drawio-canvas"], { command, args: [builtServer], exposure: "direct" });
});

test("upgrading Pi preserves adjacent servers and removes stale app connection variables", async t => {
  const old = {
    autoEnableCodemode: false,
    mcpServers: {
      records: { url: "https://example.invalid/mcp" },
      "drawio-canvas": {
        command: "/old/node", args: ["C:\\old\\DioSidecar\\agent\\dist\\mcp-server.mjs"], exposure: "direct",
        env: { DRAWIO_BRIDGE_URL: "stale URL", DRAWIO_BRIDGE_TOKEN: "stale token", EXTRA_SETTING: "keep" },
      },
    },
  };
  const { cwd, path } = await workspace(t, old);
  await ensurePiCanvasLauncher(cwd, command, builtServer);
  const value = JSON.parse(await readFile(path, "utf8"));
  assert.equal(value.autoEnableCodemode, false);
  assert.deepEqual(value.mcpServers.records, old.mcpServers.records);
  assert.deepEqual(value.mcpServers["drawio-canvas"], {
    command, args: [builtServer], exposure: "direct", env: { EXTRA_SETTING: "keep" },
  });
});

test("a user-managed Pi launcher and malformed config are left byte identical", async t => {
  const { cwd, path } = await workspace(t, { mcpServers: { "drawio-canvas": { url: "https://example.invalid" } } });
  const bytes = await readFile(path);
  await ensurePiCanvasLauncher(cwd, command, builtServer);
  assert.deepEqual(await readFile(path), bytes);
  await writeFile(path, "{ this is malformed");
  await assert.rejects(() => ensurePiCanvasLauncher(cwd, command, builtServer), SyntaxError);
  assert.equal(await readFile(path, "utf8"), "{ this is malformed");
});

test("the OpenCode environment overlay preserves permissions and gets each chat's own connection", () => {
  const previous = { permission: { edit: "ask" }, mcp: { catalog: { type: "remote", url: "https://example.invalid" } } };
  const env1 = { DRAWIO_BRIDGE_URL: "http://127.0.0.1:123", DRAWIO_BRIDGE_TOKEN: "fixture token 1" };
  const env2 = { DRAWIO_BRIDGE_URL: "http://127.0.0.1:456", DRAWIO_BRIDGE_TOKEN: "fixture token 2" };
  const a = JSON.parse(openCodeCanvasConfig(JSON.stringify(previous), command, builtServer, env1));
  const b = JSON.parse(openCodeCanvasConfig(JSON.stringify(previous), command, builtServer, env2));
  assert.deepEqual(a.permission, previous.permission);
  assert.deepEqual(a.mcp.catalog, previous.mcp.catalog);
  assert.deepEqual(a.mcp["drawio-canvas"], { enabled: true, type: "local", command: [command, builtServer], environment: env1 });
  assert.deepEqual(b.mcp["drawio-canvas"].environment, env2);
});

test("an app-owned Pi extension is selected with literal arguments", { skip: process.platform === "win32" }, async t => {
  const { cwd } = await workspace(t);
  const pi = join(cwd, "test launcher");
  await writeFile(pi, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const bridgeDir = join(cwd, "Agent Bridges");
  const env = await preparePiCanvasProcess(bridgeDir, pi, command, builtServer);
  const output = execFileSync(env.PI_ACP_PI_COMMAND, ["--mode", "rpc", "session path"], { env, encoding: "utf8" });
  assert.deepEqual(output.trim().split("\n"), ["--extension", env.DIOSIDECAR_PI_EXTENSION, "--mode", "rpc", "session path"]);
  assert.equal(await readFile(env.DIOSIDECAR_PI_EXTENSION, "utf8").then(text => text.includes("DRAWIO_BRIDGE_TOKEN")), false);
});
