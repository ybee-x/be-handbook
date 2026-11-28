import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { authenticateRunnerRequest, type RunnerIdentity } from "./auth.js";
import { daytona } from "./daytona.js";

const WORKSPACE_ROOT = "/workspace";
const MAX_FILE_BYTES = Number(process.env.RUNNER_MAX_FILE_BYTES ?? 1_048_576);
const MAX_FILES = Number(process.env.RUNNER_MAX_FILES ?? 100);
const MAX_COMMAND_SECONDS = Number(
  process.env.RUNNER_MAX_COMMAND_SECONDS ?? 120,
);

type AuthenticatedRequest = FastifyRequest & {
  runnerIdentity: RunnerIdentity | null;
};

type WorkspaceParams = { workspaceId: string };

function identity(request: FastifyRequest): RunnerIdentity {
  const current = (request as AuthenticatedRequest).runnerIdentity;
  if (!current) {
    throw Object.assign(new Error("Authentication required."), {
      statusCode: 401,
    });
  }
  return current;
}

function safeWorkspacePath(input: string): string {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > 240 ||
    input.includes("\\") ||
    input.startsWith("/")
  ) {
    throw Object.assign(new Error("A safe relative file path is required."), {
      statusCode: 400,
    });
  }

  const segments = input.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        !/^[\w.@-]+$/.test(segment),
    )
  ) {
    throw Object.assign(new Error("The file path contains an invalid segment."), {
      statusCode: 400,
    });
  }

  const resolved = path.posix.resolve(WORKSPACE_ROOT, input);
  if (!resolved.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw Object.assign(new Error("File path is outside the workspace."), {
      statusCode: 400,
    });
  }
  return resolved;
}

async function ownedSandbox(
  workspaceId: string,
  owner: RunnerIdentity,
) {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(workspaceId)) {
    throw Object.assign(new Error("Invalid workspace id."), {
      statusCode: 400,
    });
  }

  let sandbox;
  try {
    sandbox = await daytona.v2.get(workspaceId);
    await sandbox.refreshData();
  } catch {
    throw Object.assign(new Error("Workspace not found."), {
      statusCode: 404,
    });
  }

  const labels = sandbox.labels ?? {};
  if (
    labels.managed_by !== "backend-handbook" ||
    labels.owner_id !== owner.userId ||
    labels.project_id !== owner.projectId
  ) {
    throw Object.assign(new Error("Workspace not found."), {
      statusCode: 404,
    });
  }

  return sandbox;
}

const app = Fastify({
  logger: true,
  bodyLimit: 2 * 1024 * 1024,
  requestTimeout: 30_000,
});

const allowedOrigins = (process.env.RUNNER_CORS_ORIGINS ?? "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

await app.register(cors, {
  origin: allowedOrigins,
  methods: ["GET", "POST", "PUT", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type"],
  credentials: false,
});

await app.register(rateLimit, {
  max: 60,
  timeWindow: "1 minute",
});

app.decorateRequest("runnerIdentity", null);

app.addHook("preHandler", async (request, reply) => {
  if (request.url === "/health") return;

  try {
    (request as AuthenticatedRequest).runnerIdentity =
      await authenticateRunnerRequest(request);
  } catch (error) {
    const statusCode =
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : 401;
    return reply.code(statusCode).send({
      error: error instanceof Error ? error.message : "Unauthorized",
    });
  }
});

app.get("/health", async () => ({ status: "ok", provider: "daytona" }));

app.post("/v1/workspaces", async (request, reply) => {
  const owner = identity(request);
  const workspaceKey = randomUUID();
  const name = `bh-${workspaceKey.slice(0, 18)}`;

  const sandbox = await daytona.v2.create(
    process.env.DAYTONA_IMAGE || undefined,
    {
      name,
      persistent: true,
      waitSeconds: 60,
      labels: {
        managed_by: "backend-handbook",
        workspace_key: workspaceKey,
        owner_id: owner.userId,
        project_id: owner.projectId,
      },
    },
  );

  await sandbox.exec({ argv: ["mkdir", "-p", WORKSPACE_ROOT] });

  return reply.code(201).send({
    id: sandbox.id,
    state: sandbox.state,
    root: WORKSPACE_ROOT,
    persistent: sandbox.persistent ?? true,
  });
});

app.get<{ Params: WorkspaceParams }>(
  "/v1/workspaces/:workspaceId",
  async (request) => {
    const sandbox = await ownedSandbox(
      request.params.workspaceId,
      identity(request),
    );

    return {
      id: sandbox.id,
      state: sandbox.state,
      root: WORKSPACE_ROOT,
      persistent: sandbox.persistent ?? true,
    };
  },
);

app.get<{ Params: WorkspaceParams }>(
  "/v1/workspaces/:workspaceId/files",
  async (request) => {
    const sandbox = await ownedSandbox(
      request.params.workspaceId,
      identity(request),
    );

    const result = await sandbox.fs.list(WORKSPACE_ROOT, { depth: 6 });
    return {
      files: result.items
        .filter((file) => !file.isDir)
        .map((file) => ({
          path: path.posix.relative(WORKSPACE_ROOT, file.path),
          size: file.size,
          modifiedAt: file.modifiedAt,
        })),
      nextCursor: result.nextCursor ?? null,
    };
  },
);

app.put<{
  Params: WorkspaceParams;
  Body: { path: string; content: string };
}>("/v1/workspaces/:workspaceId/files", async (request, reply) => {
  const sandbox = await ownedSandbox(
    request.params.workspaceId,
    identity(request),
  );
  const body = request.body;

  if (
    !body ||
    typeof body.path !== "string" ||
    typeof body.content !== "string"
  ) {
    return reply.code(400).send({ error: "path and content are required." });
  }

  const bytes = Buffer.byteLength(body.content, "utf8");
  if (bytes > MAX_FILE_BYTES) {
    return reply.code(413).send({
      error: `File exceeds the ${MAX_FILE_BYTES}-byte limit.`,
    });
  }

  const filePath = safeWorkspacePath(body.path);
  const currentFiles = await sandbox.fs.list(WORKSPACE_ROOT, { depth: 6 });
  const alreadyExists = currentFiles.items.some((file) => file.path === filePath);
  if (
    !alreadyExists &&
    currentFiles.items.filter((file) => !file.isDir).length >= MAX_FILES
  ) {
    return reply.code(413).send({
      error: `Workspace file limit (${MAX_FILES}) reached.`,
    });
  }

  const parent = path.posix.dirname(filePath);
  await sandbox.exec({ argv: ["mkdir", "-p", parent] });
  await sandbox.fs.writeText(filePath, body.content, { atomic: true });

  return { path: body.path, bytes };
});

app.post<{
  Params: WorkspaceParams;
  Body: { argv: string[]; timeoutSeconds?: number };
}>("/v1/workspaces/:workspaceId/commands", async (request, reply) => {
  const sandbox = await ownedSandbox(
    request.params.workspaceId,
    identity(request),
  );
  const { argv, timeoutSeconds = 30 } = request.body ?? {};

  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.length > 40 ||
    argv.some(
      (part) => typeof part !== "string" || part.length > 4096,
    )
  ) {
    return reply.code(400).send({
      error: "argv must be an array of 1–40 strings.",
    });
  }

  const timeout = Math.min(
    Math.max(Number(timeoutSeconds) || 30, 1),
    MAX_COMMAND_SECONDS,
  );

  const result = await sandbox.process.run(
    { argv },
    { cwd: WORKSPACE_ROOT, timeoutSeconds: timeout },
  );

  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.output,
  };
});

app.post<{
  Params: WorkspaceParams;
  Body: { argv?: string[]; port?: number };
}>("/v1/workspaces/:workspaceId/preview", async (request, reply) => {
  const sandbox = await ownedSandbox(
    request.params.workspaceId,
    identity(request),
  );
  const argv = request.body?.argv ?? ["npm", "run", "dev"];
  const port = request.body?.port ?? 3000;

  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.length > 40 ||
    argv.some((part) => typeof part !== "string" || part.length > 4096)
  ) {
    return reply.code(400).send({ error: "A valid argv array is required." });
  }

  if (!Number.isInteger(port) || port < 3000 || port > 9999) {
    return reply.code(400).send({ error: "Preview port must be 3000–9999." });
  }

  const processes = await sandbox.process.list({ tag: "learner-preview" });
  const running = processes.items.some((process) => process.state === "running");

  if (!running) {
    await sandbox.process.start(
      { argv },
      {
        cwd: WORKSPACE_ROOT,
        name: "learner-preview",
        tag: "learner-preview",
        executionTimeoutSeconds: 0,
        keepLogs: "until_cleanup",
      },
    );
  }

  const deadline = Date.now() + 30_000;
  let listening = await sandbox.ports.isInUse(port);
  while (!listening && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    listening = await sandbox.ports.isInUse(port);
  }

  if (!listening) {
    return reply.code(504).send({
      error: `No process started listening on port ${port} within 30 seconds.`,
    });
  }

  const preview = await sandbox.ports.signedPreviewLink(port, {
    expiresInSeconds: 900,
  });

  return { url: preview.url, expiresAt: preview.expiresAt ?? null };
});

app.post<{ Params: WorkspaceParams }>(
  "/v1/workspaces/:workspaceId/start",
  async (request) => {
    const sandbox = await ownedSandbox(
      request.params.workspaceId,
      identity(request),
    );
    await sandbox.start();
    return { id: sandbox.id, state: sandbox.state };
  },
);

app.post<{ Params: WorkspaceParams }>(
  "/v1/workspaces/:workspaceId/stop",
  async (request) => {
    const sandbox = await ownedSandbox(
      request.params.workspaceId,
      identity(request),
    );
    await sandbox.stop();
    return { id: sandbox.id, state: sandbox.state, filesPreserved: true };
  },
);

app.setErrorHandler(
  (error: Error & { statusCode?: number }, _request, reply: FastifyReply) => {
    app.log.error(error);
    const statusCode =
      error.statusCode && error.statusCode >= 400 && error.statusCode < 500
        ? error.statusCode
        : 500;
    return reply.code(statusCode).send({
      error:
        statusCode === 500
          ? "Runner operation failed."
          : error.message,
    });
  },
);

const port = Number(process.env.RUNNER_PORT ?? 8787);
const host = process.env.RUNNER_HOST ?? "0.0.0.0";

await app.listen({ port, host });

const shutdown = async () => {
  await app.close();
  await daytona.close();
  process.exit(0);
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
