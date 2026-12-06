# AGENTS.md

> Project map for AI agents. Keep it factual and update it when the structure changes significantly; details live in `.ai-factory/DESCRIPTION.md`.

## Project Overview

Agent Tools (`bb-plugin-agent-tools`, CLI `bb tools`) is a BB plugin that inventories and syncs MCP servers, agent skills, CLI plugins, and OpenCode providers across all enrolled BB machines, and runs the BB server skills hub.

## Tech Stack

- **Programming language:** TypeScript (ESM, strict)
- **Framework:** BB Plugin SDK `@get-bb/plugin-sdk` `0.4.87` (BB `>=0.43`), React 19 UI
- **Database:** `node:sqlite` and BB KV; Git-backed hub skills library
- **ORM:** none — Zod 4 schemas, `js-yaml`, textual TOML editor
- **Tests:** Node built-in `node:test`

## Project Structure

```text
bb-plugin-agent-tools/
├── server.ts                     # Server entry: catalogue, drift, sync, RPC, `bb tools` CLI, sweep
├── host.ts                       # Host entry: scans, backups, atomic config/skill writes
├── app.tsx, skills-page.tsx, settings-page.tsx, app.css   # UI
├── contract.ts                   # Zod host/RPC contracts
├── agents.ts, normalize.ts, toml-mcp.ts, opencode.ts, platform.ts   # Pure models/helpers
├── skills*.ts, hub-*.ts, host-skills.ts, categories.ts, classifier.ts  # Hub skills
├── metamcp.ts, probe.ts          # MetaMCP client, endpoint probing
├── i18n.ts, i18n.en.ts           # Russian-key i18n + English dictionary
├── skill-suggest/                # Skill suggestion pipeline
├── components/, hooks/, lib/     # Native BB / shadcn UI primitives
├── skills/agent-tools/           # Bundled agent skill
├── tests/                        # node:test suites
├── docs/                         # Plugin documentation
└── .ai-factory/                  # AI Factory context
```

## Key Entry Points

| File | Purpose |
|------|---------|
| `server.ts` | Server entry (catalogue, drift/sync, RPC, CLI, sweep) |
| `host.ts` | Host entry (per-machine scan and safe writes) |
| `app.tsx` | UI entry (devices, MCP matrix, pending intake, sidebar badge) |
| `contract.ts` | Shared Zod schemas and contracts |
| `agents.ts` | Canonical CLI agent table |
| `skills-hub-service.ts` | Hub skills service |
| `package.json` | BB manifest (`server`, `host`, `app`, `skills`), scripts |

## Commands

```sh
npm run typecheck    # tsc --noEmit
npm test             # node --experimental-strip-types --test tests/*.test.ts
npm run build        # bb plugin build
test-bench .         # 3-OS clean-slate verification of the pushed commit (Linux / macOS / Windows)
```

Production installs on the live BB hub come only from GitHub: `bb plugin install git:https://github.com/VKirill/bb-plugin-agent-tools.git@<tag>` (never a local `path:`).

## Documentation

| Document | Path | Description |
|----------|------|-------------|
| README | `README.md` | User-facing overview |
| Docs index | `docs/index.md` | Entry to plugin documentation and `docs/features/` |
| Architecture | `docs/architecture.md` | Runtime architecture |
| Data model | `docs/data-model.md` | Stored state |
| API & CLI | `docs/api.md`, `docs/api-runtime.md` | RPC, host, and CLI reference |
| Conventions / Decisions | `docs/conventions.md`, `docs/decisions.md` | Coding conventions and decisions |
| Testing / Deployment | `docs/testing.md`, `docs/deployment.md` | Verification and release flow |
| Gotchas | `docs/gotchas.md` | Known pitfalls |
| Changelog | `CHANGELOG.md` | Release notes |
| UI design | `DESIGN.md`, `../docs/DESIGN.md` | Plugin UI and shared BB design system |

## AI Context Files

| File | Purpose |
|------|---------|
| `AGENTS.md` | This project map for agents |
| `.ai-factory/DESCRIPTION.md` | Project specification and tech stack |
| `.ai-factory/ARCHITECTURE.md` | Structured Modules (Technical Layer) guidelines |
| `.ai-factory/rules/base.md` | Coding conventions |
| `.ai-factory/config.yaml` | AI Factory language, paths, and git settings |
| `CLAUDE.md` | Claude Code entry (`@AGENTS.md` + GitNexus block) |

## Agent Rules

- Split shell commands into separate logical steps instead of chaining unrelated commands.
  - Wrong: `git checkout main && git pull`
  - Right: first `git checkout main`, then `git pull origin main`
- Check `git status` before editing; preserve others' uncommitted changes.
- Host writes: backup `*.bak-bb-mcp-<timestamp>` (keep 5), atomic temp-file rename, preserve permissions; merge MCP entries via `mergeEntry`.
- Edit Codex `config.toml` only via `toml-mcp.ts` (with round-trip tests); treat commented `opencode.jsonc` as read-only; never create files when `confirmedPath !== true`; never roll out machine-bound servers; auto-sync only adds. Test writes with `--dry-run` on one host first.
- Keep `~/.bb/skills` as real directories; stamp `.agent-tools-canon` before cleanup; never swallow host failures (`ok: false`).
- Server/host modules import only relative files, `node:*` (`node:sqlite`, not `better-sqlite3`), `@get-bb/plugin-sdk`, or runtime `dependencies`.
- Preserve Windows handling (`cmd /c` shims, junctions, `runGit` with `core.autocrlf=false`, `PATHEXT`).
- Route all UI strings through `t()` / `tp()` / `plural()` with English entries in `i18n.en.ts`; read `../docs/DESIGN.md` and `DESIGN.md` before UI edits.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **bb-plugin-agent-tools** (1723 symbols, 3788 relationships, 152 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/bb-plugin-agent-tools/context` | Codebase overview, check index freshness |
| `gitnexus://repo/bb-plugin-agent-tools/clusters` | All functional areas |
| `gitnexus://repo/bb-plugin-agent-tools/processes` | All execution flows |
| `gitnexus://repo/bb-plugin-agent-tools/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
