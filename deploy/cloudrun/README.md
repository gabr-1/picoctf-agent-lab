# Google Cloud Run Deployment Guide — PicoCTF Agent Lab

This directory contains production deployment configurations for running **PicoCTF Agent Lab** on **Google Cloud Run**, with secure integration for **OpenCode v2.5.1**.

---

## 1. Environment Architecture & Isolation Overview

When developing in **Google AI Studio Build Mode**, the application runs inside an isolated container sandbox. OpenCode v2.5.1 may be installed in your separate **Google Cloud Shell** terminal.

- **AI Studio Preview Container**: Runs on Google Cloud Run with its own private loopback network (`127.0.0.1`).
- **Cloud Shell VM**: Runs on a distinct developer virtual machine with its own separate network namespace and loopback interface.
- **Key Takeaway**: Setting `OPENCODE_SERVER_URL=http://localhost:4096` inside AI Studio Build preview **never reaches Google Cloud Shell**.

To operate OpenCode, choose one of the two supported deployment architectures below.

---

## 2. Supported Deployment Modes

### Pattern A: Multi-Container Sidecar on Cloud Run (Recommended)

In Cloud Run multi-container mode, both the PicoCTF Agent Lab app and the OpenCode v2.5.1 daemon run within the same Cloud Run instance pod.

- **Communication**: Both containers share the instance `localhost` loopback interface.
- **Configuration**:
  - `OPENCODE_ENABLED=true`
  - `OPENCODE_SERVER_URL=http://127.0.0.1:4096`
  - `OPENCODE_PASSWORD` injected from Secret Manager into both containers.
- **Security**: The OpenCode port (`4096`) is bound strictly to `127.0.0.1` and is never exposed to the public internet.

**Deploy with Sidecar:**
```bash
# 1. Store secrets in Google Cloud Secret Manager
echo -n "$(openssl rand -hex 32)" | gcloud secrets create opencode-password --data-file=-
echo -n "$(openssl rand -hex 32)" | gcloud secrets create terminal-access-token --data-file=-

# 2. Deploy using Knative service specification
gcloud run services replace deploy/cloudrun/service-sidecar.yaml --region=us-central1
```

---

### Pattern B: Separate Private Cloud Run Service with Remote Authentication

In this pattern, OpenCode runs as its own private Cloud Run service, and PicoCTF Agent Lab connects to it over HTTPS.

- **Communication**: HTTPS over Google Cloud internal network / service-to-service routing.
- **Configuration**:
  - `OPENCODE_ENABLED=true`
  - `OPENCODE_SERVER_URL=https://opencode-service-<hash>-<region>.a.run.app`
  - `OPENCODE_PASSWORD` required for HTTP Basic Authentication (`opencode:<password>`).
- **Security**: Ingress set to internal or authenticated IAM; public unauthenticated traffic is strictly blocked.

**Deploy with Remote Service:**
```bash
gcloud run services replace deploy/cloudrun/service-remote.yaml --region=us-central1
```

---

## 3. Two Independent Deployment Targets (Main App vs. Linux Execution Service)

To execute real Linux CTF inspection tools when the main application runs inside a restricted preview container or serverless web host, deploy the **Main PicoCTF Agent Lab Application** and the **Linux Execution Service** as two separate services:

1. **Target 1 — Main PicoCTF Agent Lab Application (`deploy/cloudrun/Dockerfile` -> `server.ts`)**
   - Hosts the React UI, challenge workspace store, multi-agent orchestrator, evidence notebook, and OpenCode integration.
   - Continues working with zero external dependencies in `PREVIEW_FALLBACK` mode when `EXECUTION_SERVICE_URL` is unset.
   - Authenticates to Target 2 server-side via Google Cloud IAM OIDC (`EXECUTION_SERVICE_IAM_AUTH=true`) or `EXECUTION_SERVICE_TOKEN`.
2. **Target 2 — Linux Execution Service (`deploy/execution-service/Dockerfile` -> `server/execution-service/index.ts`)**
   - Deployed independently on Cloud Run (`deploy/execution-service/service.yaml`, `--no-allow-unauthenticated`) or run temporarily in Cloud Shell without copying the frontend or full application.
   - Enforces authentication, explicit command approval, validated argument arrays (`shell: false`), workspace confinement, timeouts, and output caps.
   - See `deploy/execution-service/README.md` for step-by-step Cloud Run IAM and optional Cloud Shell instructions.

---

## 4. Security Invariants Enforced in Cloud Run

1. **Non-Root Execution**: Runs under unprivileged user `node` (UID 1000).
2. **Bash Execution Denied**: Both the Execution Service and OpenCode block unrestricted shell execution (`bash`, `sh`, `OPENCODE_PERMISSION='{"bash":"deny","webfetch":"deny","edit":"ask"}'`).
3. **Workspace Confinement**: Operations strictly confined to `/data/workspaces/<challengeId>`. Symlinks pointing outside are blocked.
4. **Secret Redaction**: Environment secrets (`EXECUTION_SERVICE_TOKEN`, `OPENCODE_PASSWORD`, `TERMINAL_ACCESS_TOKEN`, `OPENROUTER_API_KEY`) remain strictly server-side and are stripped before child processes or remote prompts.
5. **Human Approval Required**: Execution requests require explicit approval (`approval.approved === true`), and OpenCode patches require explicit operator confirmation.
