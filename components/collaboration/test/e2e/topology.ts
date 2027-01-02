import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createServer } from "node:net";

const execFileAsync = promisify(execFile);
const packageRoot = process.cwd();
const repositoryRoot = resolve(packageRoot, "../..");

export interface CollaborationTopology {
  readonly baseUrl: string;
  readonly ssUrl: string;
  readonly logs: () => string;
  readonly stop: () => Promise<void>;
}

async function reserveLoopbackAddress(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("cannot reserve a loopback TCP port");
  }
  const result = `127.0.0.1:${String(address.port)}`;
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) =>
      error === undefined ? resolveClose() : rejectClose(error),
    );
  });
  return result;
}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const force = setTimeout(() => {
      child.kill("SIGKILL");
    }, 8_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolveExit();
    });
    child.kill("SIGTERM");
  });
}

export async function startCollaborationTopology(): Promise<CollaborationTopology> {
  const directory = await mkdtemp(
    join(tmpdir(), "personal-site-collaboration-e2e-"),
  );
  const serverBin = join(directory, "server");
  await execFileAsync("go", ["build", "-o", serverBin, "./cmd/server"], {
    cwd: repositoryRoot,
    env: { ...process.env, CGO_ENABLED: "0" },
    timeout: 90_000,
  });
  const address = await reserveLoopbackAddress();
  const baseUrl = `http://${address}`;
  const ssUrl = `ws://${address}/api/ss/ws`;
  const configPath = join(directory, "serverConfig.xml");
  const config = [
    "<serverConfig>",
    `  <collaboration url="${ssUrl}" maxRooms="2" maxChatMessagesPerRoom="5" heartbeatTimeout="900ms" sweepInterval="50ms" participantSyncInterval="150ms" keepAliveInterval="200ms" reconnectInterval="100ms" />`,
    "</serverConfig>",
    "",
  ].join("\n");
  await writeFile(configPath, config, { mode: 0o600 });
  const child = spawn(
    serverBin,
    [
      "serve",
      `--addr=${address}`,
      `--config-xml=${configPath}`,
      `--collaboration-node=${process.execPath}`,
      `--collaboration-entry=${join(packageRoot, "dist/main.js")}`,
    ],
    {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        JWT_SECRET: "personal-site-collaboration-e2e-secret",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let logs = "";
  child.stdout.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await terminate(child);
    await rm(directory, { recursive: true, force: true });
  };
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const output = logs;
      await stop();
      throw new Error(`server exited before readiness:\n${output}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/healthz`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) break;
    } catch {
      // The listener may not be open yet.
    }
    if (Date.now() >= deadline) {
      const output = logs;
      await stop();
      throw new Error(`server did not become ready:\n${output}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  return { baseUrl, ssUrl, logs: () => logs, stop };
}

export async function loginVisitor(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/login/visitor`, {
    redirect: "manual",
  });
  const setCookies = response.headers.getSetCookie();
  const cookie = setCookies
    .map((value) => value.split(";", 1)[0])
    .find((value) => value?.startsWith("jwt="));
  if (cookie === undefined) {
    throw new Error(
      `visitor login returned ${String(response.status)} without a JWT cookie`,
    );
  }
  return cookie;
}
