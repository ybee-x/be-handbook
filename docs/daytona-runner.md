# Daytona runner service

This repository's editor currently executes its existing Node.js, SQL, API-design, and architecture examples in a browser iframe. The Daytona runner is a separate Node service that provides real isolated Linux workspaces. It does not silently change the existing playground modes.

## Architecture

```text
Browser editor
  |  platform-issued short-lived JWT
  v
Backend Handbook web server
  |  private service-to-service request
  v
runner/ (Fastify)
  |  @daytona/sdk v2
  v
One persistent Daytona sandbox per learner workspace
  |-- /workspace (learner files)
  |-- Node/npm process execution
  |-- isolated preview port
  `-- sandbox disk survives stop/start
```

The runner must be deployed as a private backend service. Do not expose the Daytona API key or JWT signing secret to the browser.

## Prerequisites

- Node.js 22.15 or later.
- A Daytona project and API key.
- Build the included Node/Fastify/Drizzle learner image once and configure its returned image ID as `DAYTONA_IMAGE`.
- A platform-side JWT issuer that signs HS256 tokens with the same `RUNNER_JWT_SECRET`.

## Run locally

```bash
cd runner
cp .env.example .env
# Fill DAYTONA_API_KEY and RUNNER_JWT_SECRET.
npm install
npm run dev
# Build the reusable learner runtime image once:
npm run build:sandbox-image
# Copy the printed DAYTONA_IMAGE=img_... value into the runner deployment environment.
```

The health endpoint is `GET /health`.

## Authentication contract

Every route except `GET /health` requires:

```http
Authorization: Bearer <short-lived-platform-jwt>
```

The token must be signed with HS256 and contain:

- `iss`: `backend-handbook` by default.
- `aud`: `daytona-runner` by default.
- `sub`: authenticated platform user ID.
- `project_id`: platform project/course workspace ID.
- `exp`: short expiry (recommended 5 minutes).

The web server must derive `sub` and `project_id` from its verified user session and authorized project membership. Never accept these identity values from browser request bodies or query parameters. The runner checks both owner and project labels every time it accesses a sandbox.

## API

All routes are relative to the runner origin.

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/workspaces` | Create a persistent learner sandbox |
| GET | `/v1/workspaces/:id` | Read workspace state |
| GET | `/v1/workspaces/:id/files` | List workspace files |
| PUT | `/v1/workspaces/:id/files` | Create/update a text file |
| POST | `/v1/workspaces/:id/commands` | Execute an argv command |
| POST | `/v1/workspaces/:id/preview` | Start app process and mint preview URL |
| POST | `/v1/workspaces/:id/start` | Resume stopped sandbox |
| POST | `/v1/workspaces/:id/stop` | Stop compute while preserving disk |

### Create workspace

```http
POST /v1/workspaces
Authorization: Bearer <platform-jwt>
```

Response:

```json
{
  "id": "daytona-sandbox-id",
  "state": "started",
  "root": "/workspace",
  "persistent": true
}
```

Persist this ID in the platform database against the authenticated user and project. Daytona sandbox labels provide a second ownership check, but they are not a replacement for the platform's workspace record and authorization policy.

### Save a file

```http
PUT /v1/workspaces/:id/files
Content-Type: application/json
Authorization: Bearer <platform-jwt>

{
  "path": "src/server.ts",
  "content": "console.log('real Node.js');"
}
```

File paths are relative to `/workspace`; traversal and absolute paths are rejected. The service enforces per-file byte limits.

### Run a command

```http
POST /v1/workspaces/:id/commands
Content-Type: application/json
Authorization: Bearer <platform-jwt>

{
  "argv": ["npm", "install"],
  "timeoutSeconds": 120
}
```

Commands are passed as an argv array (not interpolated into a shell command). The learner still controls the program executed inside their isolated sandbox.

### Start preview

```http
POST /v1/workspaces/:id/preview
Content-Type: application/json
Authorization: Bearer <platform-jwt>

{
  "argv": ["npm", "run", "dev"],
  "port": 3000
}
```

The process must bind to `0.0.0.0`. The response contains a signed, time-limited Daytona preview URL. The current implementation assumes one preview process per workspace and a 30-second startup window.

## Connect the web app

The platform web server should:

1. Authenticate the learner using the app's existing session system.
2. Verify access to the requested course/project.
3. Mint a short-lived HS256 JWT with the claims above.
4. Proxy runner calls server-to-server; do not send the Daytona key or signing secret to the browser.
5. Store the returned Daytona sandbox ID in the platform database.
6. Synchronize Monaco's changed file contents through the file endpoint.
7. Use the command endpoint for one-shot tasks such as `npm install`, tests, and migrations.
8. Use the preview endpoint for the learner's long-running Fastify/Next.js process.
9. Stop compute when the learner leaves or the workspace is idle; keep the persistent sandbox disk until the platform retention policy expires.

The current repository has no visible authentication/session or durable application database integration in its playground. The web-app proxy, database record, and Monaco UI wiring must be implemented against the platform's real auth and persistence layer before exposing this service to learners.

## Security and operational limits

- Deploy the runner on a private network or restrict ingress to the platform backend.
- Keep `DAYTONA_API_KEY` and `RUNNER_JWT_SECRET` server-side.
- Keep sandbox IDs opaque; every access verifies the owner and project labels.
- The runner accepts no arbitrary file paths outside `/workspace`.
- Command execution is shell-free and time-bounded. It is still arbitrary code execution inside the learner's sandbox.
- Do not mount platform databases, production credentials, host sockets, or other learners' storage into sandboxes.
- Configure Daytona resource quotas and project spending budgets before onboarding learners.
- Use signed private preview links rather than public preview ports.
- The first version stores workspace files on the persistent Daytona sandbox disk. For stronger durability and independent retention, add a separate object-storage or volume-backed project snapshot workflow before treating sandbox disks as the only copy of learner work.
- The included runtime image preinstalls Node.js 22, npm, Git, PostgreSQL client tools, Fastify, Drizzle ORM, pg, dotenv, Zod, tsx, TypeScript, and drizzle-kit. It does not run a PostgreSQL server; provision a separate isolated database for SQL lessons.
- Add terminal PTY streaming, process-log streaming, database provisioning/inspection, idle cleanup, concurrency quotas, and integration tests as the next milestones.

## Current implementation boundary

This service provides real Daytona sandbox creation, file I/O, shell-free command execution, preview links, ownership checks, and stop/start lifecycle operations. It is not yet wired into the existing browser playground, and it does not yet provide a browser terminal WebSocket or per-workspace PostgreSQL service.
