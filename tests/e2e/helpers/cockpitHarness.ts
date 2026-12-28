import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allocateFreePort } from "./mockZ3Stack.ts";

export const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export interface TempWorkspace {
  createDir: (prefix?: string) => string;
  cleanupAll: () => void;
}

export function createTempWorkspace(): TempWorkspace {
  const dirs: string[] = [];
  return {
    createDir(prefix = "z3-probe-e2e-") {
      const dir = mkdtempSync(path.join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanupAll() {
      while (dirs.length > 0) {
        const dir = dirs.pop();
        if (dir) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  };
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export function runCommand(
  cmd: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Command timed out: ${cmd} ${args.join(" ")}`));
    }, options.timeoutMs ?? 25_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

export function runCli(
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    useCompiled?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<CommandResult> {
  const entry = options.useCompiled
    ? [`${REPO_ROOT}/dist/cli/index.js`, ...args]
    : ["--experimental-strip-types", `${REPO_ROOT}/src/cli/index.ts`, ...args];
  return runCommand(process.execPath, entry, options);
}

export interface CockpitServerHandle {
  port: number;
  baseUrl: string;
  stop: () => Promise<void>;
  getLogs: () => { stdout: string; stderr: string };
}

export async function startCockpitProcess(
  envOverrides: Record<string, string | undefined> = {},
  options: { useCompiled?: boolean; startupTimeoutMs?: number } = {},
): Promise<CockpitServerHandle> {
  const port = await allocateFreePort();
  const entry = options.useCompiled
    ? [`${REPO_ROOT}/dist/server/index.js`]
    : ["--experimental-strip-types", `${REPO_ROOT}/src/server/index.ts`];

  const child = spawn(process.execPath, entry, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      COCKPIT_HOST: "127.0.0.1",
      COCKPIT_PORT: String(port),
      POLL_INTERVAL_MS: "5000",
      DEMO_MODE: "false",
      ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
  child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + (options.startupTimeoutMs ?? 10_000);

  const stop = async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
          resolve();
        }, 2000);
        child.once("close", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
  };

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const logs = {
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      };
      throw new Error(
        `Cockpit server exited early (code=${child.exitCode}): ${logs.stderr || logs.stdout}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.status > 0) {
        return {
          port,
          baseUrl,
          stop,
          getLogs: () => ({
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          }),
        };
      }
    } catch {
      await new Promise((r) => setTimeout(r, 75));
    }
  }

  await stop();
  throw new Error(
    `Timed out waiting for cockpit server on ${baseUrl}. stderr=${Buffer.concat(stderrChunks).toString("utf8")}`,
  );
}

export interface SseFrame {
  event?: string;
  data?: string;
  comment?: string;
}

export async function readSseFrames(
  url: string,
  options: { maxFrames?: number; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; frames: SseFrame[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4000);
  const frames: SseFrame[] = [];
  const maxFrames = options.maxFrames ?? 2;

  try {
    const res = await fetch(url, {
      headers: options.headers,
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      return { status: res.status, headers: res.headers, frames };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (frames.length < maxFrames) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const rawBlock of parts) {
        if (!rawBlock.trim()) continue;
        const frame: SseFrame = {};
        for (const line of rawBlock.split(/\r?\n/)) {
          if (line.startsWith(":")) {
            frame.comment = line.slice(1).trim();
          } else if (line.startsWith("event:")) {
            frame.event = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            frame.data = line.slice(5).trim();
          }
        }
        frames.push(frame);
        if (frames.length >= maxFrames) {
          controller.abort();
          break;
        }
      }
    }

    return { status: res.status, headers: res.headers, frames };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { status: 200, headers: new Headers(), frames };
    }
    throw err;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
