# PicoCTF Linux Execution Service (Standalone Deployment)

The **Linux Execution Service** is a separately deployable microservice that executes approved, workspace-confined CTF inspection commands on a real Linux runtime over an authenticated HTTPS API.

The main **PicoCTF Agent Lab** application (hosted in Google AI Studio or Cloud Run) stays independent and communicates exclusively with this service from its **server-side backend** (`RemoteExecutionClient`). No execution-service tokens or IAM credentials are ever exposed to the browser.

---

## Target 1 vs. Target 2 Architecture

- **Target 1 — Main PicoCTF Agent Lab Application (`server.ts` + Vite SPA):**
  - Hosts the UI, challenge database, `SharedEvidenceStore`, multi-agent orchestration, adaptive tutoring, OpenCode integration, and `SandboxTerminalService`.
  - Runs cleanly **without** an execution service (`PREVIEW_FALLBACK` mode).
  - Configured via `EXECUTION_SERVICE_URL`, `EXECUTION_SERVICE_IAM_AUTH=true` (on Cloud Run), or `EXECUTION_SERVICE_TOKEN` (Bearer token).
- **Target 2 — Linux Execution Service (`server/execution-service/index.ts`):**
  - Exposes a restricted HTTPS API (`/api/execution/health`, `/environment`, `/tools`, `/test`, `/workspace/sync`, `/workspace/files/:challengeId`, `/workspace/file`, `/execute`, `/executions/:executionId`, `/cancel`, `/session/close`).
  - Never exposes an unrestricted shell endpoint (`bash`, `sh`, scripts, shell metacharacters, and path traversal are blocked).
  - Requires authentication (Google Cloud IAM OIDC JWT or `EXECUTION_SERVICE_TOKEN`) and explicit command approval (`approval.approved === true`) on every execution request.

---

## Deploying to Google Cloud Run (Recommended Production Setup)

### 1. Build and Deploy Target 2 (Linux Execution Service)

Deploy without `--allow-unauthenticated` so Cloud Run enforces IAM service-to-service authentication:

```bash
gcloud builds submit \
  --tag REGION-docker.pkg.dev/PROJECT_ID/picoctf/linux-execution-service:latest \
  -f deploy/execution-service/Dockerfile .

gcloud run deploy picoctf-linux-execution-service \
  --image REGION-docker.pkg.dev/PROJECT_ID/picoctf/linux-execution-service:latest \
  --region us-central1 \
  --no-allow-unauthenticated
```

Grant the main application's Cloud Run service account `roles/run.invoker` on `picoctf-linux-execution-service`:

```bash
gcloud run services add-iam-policy-binding picoctf-linux-execution-service \
  --region us-central1 \
  --member="serviceAccount:MAIN_APP_SA@PROJECT_ID.iam.gserviceaccount.com" \
  --role="roles/run.invoker"
```

### 2. Configure Target 1 (Main PicoCTF Agent Lab App)

Set on the main application service:

```bash
EXECUTION_SERVICE_URL=https://picoctf-linux-execution-service-HASH-uc.a.run.app
EXECUTION_SERVICE_IAM_AUTH=true
EXECUTION_SERVICE_AUDIENCE=https://picoctf-linux-execution-service-HASH-uc.a.run.app
```

When `EXECUTION_SERVICE_IAM_AUTH=true`, `RemoteExecutionClient` automatically fetches an OIDC identity token from the GCP metadata server and sends `Authorization: Bearer <OIDC_JWT>`.

---

## Optional Temporary Development in Google Cloud Shell

If you only want a temporary Linux execution host during development without deploying Cloud Run or copying the entire app into Cloud Shell:

1. Generate a strong secret token: `openssl rand -hex 32`
2. Run **only** the execution service entrypoint in Cloud Shell:
   ```bash
   EXECUTION_SERVICE_TOKEN="<your-token>" EXECUTION_SERVICE_PORT=5000 \
     npx tsx server/execution-service/index.ts
   ```
3. Expose port `5000` over an authenticated HTTPS tunnel (such as Cloud Shell Web Preview or ngrok/Cloudflare Tunnel) and set `EXECUTION_SERVICE_URL` + `EXECUTION_SERVICE_TOKEN` in **Settings -> Linux Execution Service** (stored server-side only).
4. **Important:** Cloud Shell sessions are ephemeral and non-persistent. PicoCTF Agent Lab only reports `CONNECTED` after both an authenticated `/api/execution/health` check and a real approved `/api/execution/test` command succeed.
