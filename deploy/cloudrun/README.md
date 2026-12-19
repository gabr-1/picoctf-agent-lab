# Google Cloud Run Deployment Guide — PicoCTF Agent Lab

This directory contains production deployment configurations for running **PicoCTF Agent Lab** on **Google Cloud Run**, with a permanent multi-container **OpenCode v2.5.1 sidecar** deployment (`service-sidecar.yaml`) as well as an optional separate remote service pattern (`service-remote.yaml`).

---

## 1. Environment Architecture & Isolation Overview

When developing in **Google AI Studio Build Mode**, the application runs inside an isolated container sandbox. OpenCode v2.5.1 may be installed in your separate **Google Cloud Shell** terminal.

- **AI Studio Preview Container**: Runs on Google Cloud Run with its own private loopback network (`127.0.0.1`).
- **Cloud Shell VM**: Runs on a distinct developer virtual machine with its own separate network namespace and loopback interface.
- **Key Takeaway**: Setting `OPENCODE_SERVER_URL=http://localhost:4096` inside AI Studio Build preview **never reaches Google Cloud Shell**. For permanent hosted operation, deploy the two-container Cloud Run sidecar service below or use an authenticated remote HTTPS server.

---

## 2. Permanent Multi-Container Sidecar Deployment (`service-sidecar.yaml`)

In Cloud Run `gen2` multi-container mode, both containers run inside the same Cloud Run instance pod and share the pod loopback (`127.0.0.1`) and mounted volumes:

1. **Main Application Container (`app`, `deploy/cloudrun/Dockerfile`)**:
   - Serves the React frontend and Express API on public HTTPS ingress (`containerPort: 8080`).
   - Preserves all existing workspace, challenge intelligence, evidence notebook, terminal sandbox, and agent orchestration functionality.
   - Base container image keeps Stage 6 disabled by default (`OPENCODE_ENABLED=false`) with empty credentials until explicitly configured at deploy time via `service-sidecar.yaml` and Google Secret Manager.
   - Connects to the sidecar at `OPENCODE_SERVER_URL=http://127.0.0.1:4096` using HTTP Basic Authentication (`username: opencode`, password from `OPENCODE_PASSWORD`).

2. **OpenCode v2.5.1 Sidecar Container (`opencode-sidecar`, `deploy/cloudrun/Dockerfile.opencode`)**:
   - Exposes **no public Cloud Run port** (never publicly reachable).
   - Binds strictly to `127.0.0.1:4096` (`opencode serve --hostname 127.0.0.1 --port 4096`).
   - Fails closed at startup if `OPENCODE_PASSWORD` is missing.
   - Enforces HTTP Basic Authentication (`opencode` / `OPENCODE_PASSWORD` via Google Secret Manager).
   - Enforces `OPENCODE_PERMISSION='{"bash":"deny","webfetch":"deny","edit":"ask"}'` and mounts **only** `workspaces` and `opencode` subpaths (never `/data/challenges.json` or application tokens).

### Prerequisites & Secret Manager Setup

Create the service account, persistent Cloud Storage bucket, Artifact Registry images, and Secret Manager secrets before replacing the Cloud Run service:

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export DATA_BUCKET="picoctf-agent-lab-data-${PROJECT_ID}"

# 1. Create dedicated least-privilege service account
gcloud iam service-accounts create picoctf-app-sa \
  --display-name="PicoCTF Agent Lab Cloud Run SA"

# 2. Create persistent Cloud Storage bucket for /data (project files + OpenCode sessions)
gcloud storage buckets create "gs://${DATA_BUCKET}" --location="${REGION}" --uniform-bucket-level-access
gcloud storage buckets add-iam-policy-binding "gs://${DATA_BUCKET}" \
  --member="serviceAccount:picoctf-app-sa@${PROJECT_ID}.iam.gserviceaccount.com" \
  --role="roles/storage.objectAdmin"

# 3. Store required credentials in Google Cloud Secret Manager (never commit secrets to YAML or git)
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create opencode-password --data-file=-
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create terminal-access-token --data-file=-

# Optional: add OPENROUTER_API_KEY or OPENCODE_API_KEY in Secret Manager if upstream LLM calls are enabled
for SECRET_NAME in opencode-password terminal-access-token; do
  gcloud secrets add-iam-policy-binding "${SECRET_NAME}" \
    --member="serviceAccount:picoctf-app-sa@${PROJECT_ID}.iam.gserviceaccount.com" \
    --role="roles/secretmanager.secretAccessor"
done

# 4. Build and push both container images
gcloud builds submit --tag "${REGION}-docker.pkg.dev/${PROJECT_ID}/picoctf/picoctf-agent-lab:latest" \
  -f deploy/cloudrun/Dockerfile .
gcloud builds submit --tag "${REGION}-docker.pkg.dev/${PROJECT_ID}/picoctf/opencode-sidecar:v2.5.1" \
  -f deploy/cloudrun/Dockerfile.opencode .

# 5. Update placeholders in deploy/cloudrun/service-sidecar.yaml (PROJECT_ID, REGION, PROJECT_HASH, PICOCTF_DATA_BUCKET) and deploy
gcloud run services replace deploy/cloudrun/service-sidecar.yaml --region="${REGION}"
```

---

## 3. Reliability, Health Checks, Storage & Scaling

### Container Startup Ordering & Health Checks
- **Startup Dependency**: `run.googleapis.com/container-dependencies: '{"app":["opencode-sidecar"]}'` instructs Cloud Run to wait until `opencode-sidecar` passes its `startupProbe` before starting `app`.
- **Sidecar Probes (`opencode-sidecar`)**: `startupProbe` and `livenessProbe` check `tcpSocket` on port `4096`. If the OpenCode process exits or stops listening, Cloud Run automatically restarts the sidecar container.
- **App Probes (`app`)**: `startupProbe` and `livenessProbe` poll `GET /api/system/health` on port `8080`. Stages 1–5 continue serving traffic even if OpenCode temporarily restarts.
- **Automatic Backend Reconnection**: `OpenCodeService` forces a fresh health probe whenever cached sidecar status was unavailable, retries once after transient `502`/`503`/`504` or connection errors during sidecar restarts, and recreates invalidated `remoteSessionId` handles (`404`/`410`) automatically.

### Persistent Storage Plan (`/data`)
- `service-sidecar.yaml` uses Cloud Storage FUSE (`csi.driver: gcsfuse.run.googleapis.com`) mounted at `/data` in `app`, and isolated via `subPath` into `opencode-sidecar` (`/data/workspaces` and `/data/opencode`).
- This persists challenge definitions (`challenges.json`), uploaded artifacts, Evidence Notebook state, terminal history, and OpenCode sessions across container restarts and scale-to-zero events.
- **GCS FUSE Non-POSIX Limits & Single-Writer Concurrency Note**: Cloud Storage FUSE does **not** implement POSIX `flock` locking or cross-instance atomic overwrite semantics, and object reads/renames can transiently raise `EIO`/`EBUSY`/`ESTALE`. All file-backed JSON stores serialize writes within a single Node process via `jsonFilePersistence.ts` (retrying transient mount I/O errors instead of wiping data to `[]`, backing up malformed JSON before recovery, and handling non-POSIX rename edge cases), and `service-sidecar.yaml` sets `autoscaling.knative.dev/maxScale: "1"` by default to prevent multi-instance write conflicts. For horizontal scaling (`maxScale > 1`), migrate storage to Cloud SQL / Firestore or Filestore.

### Minimum Instances (`minScale`) & Billing Implications
Each running Cloud Run instance allocates **3 vCPU and 3 GiB RAM combined** (`2 vCPU / 2 GiB` for `app` + `1 vCPU / 1 GiB` for `opencode-sidecar`):

- **`autoscaling.knative.dev/minScale: "0"` (Default — Lowest Cost)**:
  - Scales to zero when idle; you pay only for active request/CPU processing time plus minimal GCS storage/operations.
  - Trade-off: First request after idle incurs a cold start (~5–15s) while Cloud Run starts `opencode-sidecar` (`startupProbe`), mounts GCS FUSE, and starts `app`.
- **`autoscaling.knative.dev/minScale: "1"` (Always-On Low Latency)**:
  - Keeps 1 warm pod (`app` + `opencode-sidecar`) resident at all times, eliminating cold starts and preserving in-memory session responsiveness.
  - Trade-off: Continuous billing for 1 idle instance (~3 vCPU + 3 GiB RAM 24/7 under Cloud Run instance-based or CPU-idle billing) plus GCS FUSE operations. Recommended when predictable sub-second interactive OpenCode latency is required.

---

## 4. Alternative Modes

### Remote Authenticated OpenCode Service (`service-remote.yaml`)
For development or decoupled deployments, OpenCode can remain a separate private Cloud Run service (`OPENCODE_SERVER_URL=https://...`, authenticated with `OPENCODE_PASSWORD` HTTP Basic Auth and Cloud Run IAM). Never expose an unauthenticated OpenCode endpoint publicly.

### Two Independent Execution Targets (Main App vs. Linux Execution Service)
If real Linux CTF tool execution must be decoupled from the main app host, deploy `deploy/execution-service/Dockerfile` (`deploy/execution-service/service.yaml`, `--no-allow-unauthenticated`) separately and connect via `EXECUTION_SERVICE_URL` + Cloud Run IAM (`EXECUTION_SERVICE_IAM_AUTH=true`). See `deploy/execution-service/README.md`.

---

## 5. Security Invariants Enforced in Cloud Run

1. **Non-Root Execution**: Both `app` and `opencode-sidecar` run as unprivileged user `node` (UID 1000).
2. **Bash & Webfetch Denied**: OpenCode runs with `OPENCODE_PERMISSION='{"bash":"deny","webfetch":"deny","edit":"ask"}'`; terminal execution enforces `shell: false`, validated arg arrays, and approval gates.
3. **Workspace Confinement**: `opencode-sidecar` only mounts `workspaces` and `opencode` subpaths; `OpenCodeService` enforces path traversal checks, symlink audits, and explicit human approval before any proposed patch is written to `/data/workspaces`.
4. **Secret Isolation**: `OPENCODE_PASSWORD` and `TERMINAL_ACCESS_TOKEN` are stored in Google Secret Manager, injected server-side only, redacted from prompts/responses, and never exposed to the browser.
