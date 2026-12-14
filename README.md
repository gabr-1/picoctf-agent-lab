# PicoCTF Agent Lab

An AI-assisted educational CTF analysis, evidence verification, and isolated Linux workspace platform for authorized CTF practice problems.

> **Authorized Use Only:** This platform is intended exclusively for authorized educational CTF challenges (such as picoCTF practice problems) inside isolated per-challenge workspaces. Autonomous AI shell execution (`aiCommandExecutionEnabled: false`, `commandExecutionEnabled: false`) and automatic file patching (`autoApplyDisabled: true`) remain permanently disabled.

## Implemented Capabilities (Stages 1–6)

- **Stage 1 — Foundation & Persistence:** React + TypeScript + Vite + Tailwind CSS v4 frontend paired with an Express + WebSocket backend on port `3000`, atomic local JSON + workspace file persistence (`data/`), and cascade cleanup on challenge deletion.
- **Stage 2 — Isolated Educational Terminal:** `xterm.js` workspace shell via `/ws/terminal` with `PreviewSandboxDriver` (in-process confined filesystem, default without Docker) and optional `ContainerSandboxDriver` (`--network=none` ephemeral Docker container when Docker is installed), path confinement, symlink auditing, and command history.
- **Stage 3 — Dynamic Model Registry & Intelligent Routing:** Live OpenRouter discovery (`free_first` routing default), heuristic context window estimation, rate/context/timeout fallback retry chains, and backend-only `OPENROUTER_API_KEY` handling.
- **Stage 4 — Multi-Agent Orchestration:** Bounded coordinator + specialist analysts (Challenge, Digital Forensics, Reverse Engineering, Cryptography, Web, Verification), per-run token/cost ledger, contradiction detection, and real-time polling dashboard.
- **Stage 5 — Challenge Intelligence, Evidence & Verification:** Structured classification and adaptive investigation planner, interactive provenance-tracked Evidence Notebook with auto-synced specialist findings and hypothesis tracking, 4-level progressive hints + Socratic learning tutor, and independent evidence verifier with 10-section Markdown report export.
- **Stage 6 — Optional OpenCode Workspace Assistant:** Connects optionally to a local `opencode serve` HTTP server (`OPENCODE_SERVER_URL`) or local `opencode` CLI (`OPENCODE_CLI_PATH`), strictly confined to each challenge's `/workspace`, redacting/excluding all process secrets, streaming responses, and staging any proposed file edits as reviewable diffs that require explicit human approval before writing. When OpenCode is unavailable, Stages 1–5 remain fully functional.

## Project Structure

- `server.ts` — Express + WebSocket HTTP server entry point on port `3000`
- `shared/types.ts` — Shared TypeScript contracts across Stages 1–6
- `server/providers/` — `OpenRouterProvider` and `ProviderRegistry`
- `server/terminal/` — `SandboxTerminalService`, `PreviewSandboxDriver`, `ContainerSandboxDriver`, path confinement, and WebSocket gateway
- `server/services/` — Model router, orchestration engine, intelligence planner, evidence workspace, adaptive tutor, independent verifier, and `OpenCodeService`
- `server/storage/` — Atomic JSON stores (`JsonFileChallengeStore`, `Stage5WorkspaceStore`, `OpenCodeWorkspaceStore`)
- `server/routes/` — Protected Express API routers (`/api/challenges`, `/api/models`, `/api/agents`, `/api/intelligence`, `/api/evidence`, `/api/learning`, `/api/verification`, `/api/opencode`, `/api/terminal`, `/api/system`)
- `src/` — React + TypeScript + Tailwind CSS UI components and in-memory operator auth client

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` (optional; works out-of-the-box for local workspace & deterministic fallback modes):
   - **Linux / macOS:**
     ```bash
     cp .env.example .env
     ```
   - **Windows PowerShell:**
     ```powershell
     Copy-Item .env.example .env
     ```
3. Optional environment variables in `.env`:
   - `OPENROUTER_API_KEY` — Enables live OpenRouter model discovery and AI inference (free-first by default)
   - `TERMINAL_ACCESS_TOKEN` / `TERMINAL_AUTH_REQUIRED=true` — Enables Bearer token protection across all APIs & terminal WebSockets
   - `OPENCODE_SERVER_URL` (e.g., `http://127.0.0.1:4096`) or `OPENCODE_CLI_PATH` — Connects Stage 6 to a local `opencode serve` daemon or CLI (`OPENCODE_ENABLED=false` disables probing)
   - `TERMINAL_DRIVER=container` — Uses ephemeral `--network=none` Docker containers when Docker is running
4. Start the development server on `http://localhost:3000`:
   ```bash
   npm run dev
   ```

## Available Scripts

- `npm run dev` — Start Express + Vite + WebSocket development server on port `3000`
- `npm run build` — Run TypeScript type check and build production assets into `dist/`
- `npm run lint` — Run TypeScript (`tsc --noEmit`) and ESLint across all workspace files
- `npm test` — Run all Stage 1–6 automated test suites (`tsx --test`)
- `npm start` — Run the server (`NODE_ENV=production` serves compiled `dist/` assets)