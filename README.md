# PicoCTF Agent Lab

An educational CTF challenge management workspace and modular foundation for AI-assisted solving, independent verification, and isolated terminal workflows.

> **Authorized Use Only:** This platform is designed exclusively for authorized educational CTF challenges (such as picoCTF practice problems) and isolated training workspaces.

## Stage 1 & Stage 2 Scope

- **React + TypeScript + Vite Dashboard:** Manage challenges by category, difficulty, status, and points; track flags and investigation notes.
- **Integrated Educational Linux Terminal (Stage 2):** `xterm.js` terminal inside each challenge workspace connected via `/ws/terminal`, featuring dark Linux styling, resizing, scrollback, command history, clear screen, copy/paste, and live connection status.
- **Modular `SandboxDriver` Architecture:**
  - `PreviewSandboxDriver`: Default in AI Studio preview; operates strictly in-process inside the active challenge's `/workspace` directory without spawning host shells or executing host commands.
  - `ContainerSandboxDriver`: Ephemeral `--network=none` Docker runner for environments with a live Docker daemon.
- **Local JSON & File Persistence:** Swappable `ChallengeStore` interface backed by `JsonFileChallengeStore` (`data/challenges.json` and per-challenge directories under `data/workspaces/`).
- **Dynamic Provider Registry & Future Interfaces:** Typed interfaces for model providers (`free_first` routing without hardcoded unverified model names), multi-agent roles, and human-approved AI execution (AI execution remains disabled until Stage 4).
- **GitHub Codespaces Ready:** Preconfigured `.devcontainer/devcontainer.json` targeting Node.js 22 and port `3000`.

## Project Structure

- `server.ts` — Express + WebSocket HTTP server entry point on port `3000`
- `shared/types.ts` — Shared TypeScript domain contracts
- `server/interfaces/` — Modular interfaces for storage, dynamic model providers, agents, and sandboxed terminal services
- `server/storage/` — `JsonFileChallengeStore` with atomic JSON writes and path confinement checks
- `server/terminal/` — `SandboxTerminalService`, `PreviewSandboxDriver`, `ContainerSandboxDriver`, `TerminalHistoryStore`, `toolAvailability`, and `terminalWsGateway`
- `server/providers/` — `ProviderRegistry` for runtime/environment-configured model definitions
- `server/routes/` — Express routers (`/api/challenges`, `/api/terminal`, `/api/system`)
- `server/validation/` — Input validation for challenge creation and updates
- `src/` — React + TypeScript + Tailwind CSS + xterm.js dashboard UI

## Local Setup

1. Install dependencies using npm:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` if customizing ports, storage paths, or backend-only provider credentials:
   ```bash
   cp .env.example .env
   ```
3. Start the development server on `http://localhost:3000`:
   ```bash
   npm run dev
   ```

## Available Scripts

- `npm run dev` — Start Express + Vite + WebSocket development server on port `3000`
- `npm run build` — Type-check with TypeScript and build the Vite frontend into `dist/`
- `npm run lint` — Run TypeScript type-checking and ESLint across `src/`, `server/`, `shared/`, and `server.ts`
- `npm test` — Run terminal sandbox, isolation, and WebSocket gateway tests
- `npm start` — Run the server (`tsx server.ts`; set `NODE_ENV=production` after `npm run build` to serve static `dist/`)

## GitHub Codespaces

1. Open the repository in GitHub Codespaces.
2. `.devcontainer/devcontainer.json` installs Node.js 22, Python 3.12, and runs `npm install`.
3. Run `npm run dev` and open the forwarded port `3000`.