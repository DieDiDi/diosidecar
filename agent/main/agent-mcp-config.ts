// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const service = "drawio-canvas";
const canvasVars = new Set([
  "DRAWIO_BRIDGE_URL", "DRAWIO_BRIDGE_TOKEN", "DRAWIO_WINDOW_ID", "DRAWIO_ELK_URL", "DRAWIO_SHAPE_INDEX_PATH",
]);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function jsonObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!object(value)) throw new Error("Expected an MCP configuration object");
  return value;
}

function childObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!object(value)) throw new Error("Expected an MCP server map");
  return value;
}

/** Older OpenCode versions discover MCP locally. Keep this fallback scoped to the process. */
export function openCodeCanvasConfig(
  configContent: string | undefined, command: string, serverPath: string, env: Record<string, string>,
): string {
  const config = configContent?.trim() ? jsonObject(configContent) : {};
  const mcp = childObject(config.mcp);
  return JSON.stringify({
    ...config,
    mcp: { ...mcp, [service]: { type: "local", command: [command, serverPath], environment: env, enabled: true } },
  });
}

const piWrites = new Map<string, Promise<void>>();

async function readPiConfig(path: string): Promise<string | undefined> {
  let info;
  try { info = await lstat(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  if (!info.isFile()) throw new Error("Pi's MCP configuration is not a regular file");
  return readFile(path, "utf8");
}

function isManagedPiLauncher(value: unknown): value is Record<string, unknown> {
  if (!object(value) || typeof value.command !== "string") return false;
  const { args } = value;
  return (Array.isArray(args) && args.length === 1 && typeof args[0] === "string" &&
    /(?:^|[\\/])agent[\\/]dist[\\/]mcp-server\.mjs$/i.test(args[0]));
}

async function updatePiLauncher(cwd: string, command: string, serverPath: string) {
  const dir = join(cwd, ".pi");
  try { await mkdir(dir); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  if (!(await lstat(dir)).isDirectory()) throw new Error("Pi's project configuration path is not a regular directory");
  const path = join(dir, "mcp.json");
  const previous = await readPiConfig(path);
  const config = previous === undefined ? {} : jsonObject(previous);
  const servers = childObject(config.mcpServers);
  const original = servers[service];
  // Existing named servers we didn't install belong to the user.
  if (original !== undefined && !isManagedPiLauncher(original)) return;
  const launcher: Record<string, unknown> = { exposure: "direct", ...(original ?? {}), command, args: [serverPath] };
  if (object(launcher.env)) {
    // Versions before 0.2 wrote the previous connection's URL/token to this file.
    // The spawned Pi MCP server now inherits these values from its own process.
    launcher.env = Object.fromEntries(Object.entries(launcher.env).filter(([key]) => !canvasVars.has(key)));
    if (!Object.keys(launcher.env as object).length) delete launcher.env;
  }
  if (JSON.stringify(original) === JSON.stringify(launcher)) return;
  const next = JSON.stringify({ ...config, mcpServers: { ...servers, [service]: launcher } }, null, 2) + "\n";
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, next, { flag: "wx", mode: 0o600 });
    if (previous === undefined) await link(temp, path); // Do not replace a file created concurrently.
    else {
      if (await readPiConfig(path) !== previous) throw new Error("Pi's MCP configuration changed while preparing its launcher");
      await rename(temp, path);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

/** pi-acp 0.0.34 retains ACP MCP descriptors but does not start the servers. */
export function ensurePiCanvasLauncher(cwd: string, command: string, serverPath: string): Promise<void> {
  const pending = piWrites.get(cwd) ?? Promise.resolve();
  const next = pending.catch(() => {}).then(() => updatePiLauncher(cwd, command, serverPath));
  piWrites.set(cwd, next);
  return next.finally(() => { if (piWrites.get(cwd) === next) piWrites.delete(cwd); });
}

const piExtension = `export default function register(pi) {
  pi.registerMcpServer?.("drawio-canvas", {
    command: process.env.DIOSIDECAR_PI_MCP_NODE,
    args: [process.env.DIOSIDECAR_PI_MCP_SERVER],
    exposure: "direct",
  });
}
`;

const piWrapper = `#!/bin/sh
exec "$DIOSIDECAR_PI_EXECUTABLE" --extension "$DIOSIDECAR_PI_EXTENSION" "$@"
`;

async function installStaticFile(path: string, content: string, mode: number) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, content, { flag: "wx", mode });
    try { await link(temp, path); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (!(await lstat(path)).isFile() || (await readFile(path, "utf8")) !== content) {
        throw new Error("Unexpected content in DioSidecar's Pi launcher directory");
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

/** Register only DioSidecar's server in recent Pi. Its normal project trust still applies to project code. */
export async function preparePiCanvasProcess(
  bridgeDir: string, pi: string, node: string, server: string,
): Promise<Record<string, string>> {
  if (process.platform === "win32") return { PI_ACP_PI_COMMAND: pi };
  const dir = join(bridgeDir, "diosidecar-pi");
  const extension = join(dir, "canvas-extension.mjs");
  const wrapper = join(dir, "pi-with-canvas");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await Promise.all([
    installStaticFile(extension, piExtension, 0o600),
    installStaticFile(wrapper, piWrapper, 0o700),
  ]);
  return {
    PI_ACP_PI_COMMAND: wrapper,
    DIOSIDECAR_PI_EXECUTABLE: pi,
    DIOSIDECAR_PI_EXTENSION: extension,
    DIOSIDECAR_PI_MCP_NODE: node,
    DIOSIDECAR_PI_MCP_SERVER: server,
  };
}
