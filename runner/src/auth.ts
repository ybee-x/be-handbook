import { jwtVerify } from "jose";
import type { FastifyRequest } from "fastify";

export interface RunnerIdentity {
  userId: string;
  projectId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    runnerIdentity: RunnerIdentity | null;
  }
}

const secretValue = process.env.RUNNER_JWT_SECRET;
if (!secretValue || Buffer.byteLength(secretValue) < 32) {
  throw new Error("RUNNER_JWT_SECRET must contain at least 32 bytes.");
}

const secret = new TextEncoder().encode(secretValue);

export async function authenticateRunnerRequest(
  request: FastifyRequest,
): Promise<RunnerIdentity> {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) {
    throw Object.assign(new Error("Missing bearer token."), { statusCode: 401 });
  }

  const token = authorization.slice("Bearer ".length).trim();
  if (!token) {
    throw Object.assign(new Error("Missing bearer token."), { statusCode: 401 });
  }

  try {
    const { payload } = await jwtVerify(token, secret, {
      issuer: process.env.RUNNER_JWT_ISSUER ?? "backend-handbook",
      audience: process.env.RUNNER_JWT_AUDIENCE ?? "daytona-runner",
      algorithms: ["HS256"],
    });

    const userId = typeof payload.sub === "string" ? payload.sub : "";
    const projectId =
      typeof payload.project_id === "string" ? payload.project_id : "";

    if (!userId || !projectId) {
      throw new Error("Token must include sub and project_id claims.");
    }

    return { userId, projectId };
  } catch {
    throw Object.assign(new Error("Invalid or expired runner token."), {
      statusCode: 401,
    });
  }
}
