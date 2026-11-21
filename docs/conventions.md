---
title: Agent Tools conventions
type: conventions
created: 2026-11-21
updated: 2026-11-21
status: active
confidence: high
tags: [conventions, typescript, i18n, safety]
sources:
  - tsconfig.json
  - package.json
  - components.json
  - agents.ts
  - contract.ts
  - normalize.ts
  - toml-mcp.ts
  - platform.ts
  - opencode.ts
  - skills.ts
  - host-skills.ts
  - skill-tree.ts
  - skills-sync.ts
  - host.ts
  - server.ts
  - app.tsx
  - settings-page.tsx
  - i18n.ts
  - i18n.en.ts
  - tests/runtime-imports.test.ts
  - tests/i18n.test.ts
---
# Agent Tools conventions
Codebase rules for module boundaries, single-source configuration tables, bilingual strings, and safe host-file edits across the plugin.

## TypeScript and module boundaries

- **Strict ES2022 modules:** `tsconfig.json` enables `strict: true`, `target: "ES2022"`, `module: "ESNext"`, `moduleResolution: "bundler"`, `allowImportingTsExtensions: true`, `jsx: "react-jsx"`, `@/*` path mapping, and `noEmit: true` (`tsconfig.json:1-29`).
- **Declared entry points:** `package.json` registers `./server.ts`, `./host.ts`, `./app.tsx`, and `./skills` against BB `>=0.43` and `@get-bb/plugin-sdk` `>=0.4.87` (`package.json:21-38`).
- **Managed-install dependency boundary:** Server and host `.ts` modules (including `skill-suggest/*.ts`) import only relative modules, `node:` built-ins, `@get-bb/plugin-sdk`, or packages declared in `package.json` `dependencies` (`package.json:39-48`, `tests/runtime-imports.test.ts:6-28`). BB's SQLite database is opened via Node's built-in `node:sqlite` rather than native `better-sqlite3` (`tests/runtime-imports.test.ts:30-32`).
- **Pure-module isolation:** `agents.ts`, `skills.ts`, `platform.ts`, and `opencode.ts` avoid Node-only and UI-framework imports so server, host, React UI, and unit tests share them directly (`agents.ts:1-3`, `skills.ts:1-3`, `platform.ts:1-4`, `opencode.ts:1-7`, `i18n.ts:176-180`).
- **UI component aliases:** Frontend pages consume native BB/shadcn primitives under `@/components/ui`, `@/lib`, and `@/hooks` configured in `components.json` (`components.json:11-20`, `app.tsx:40-45`, `settings-page.tsx:6-9`).

## Single-source tables and extension points

| Domain | Canonical definition | Scope |
|---|---|---|
| CLI MCP agents | `AGENTS` (`agents.ts:56-120`) | Binaries, config paths, dialects, BB providers, and `confirmedPath` flags; see [MCP catalogue](features/mcp-catalog.md) |
| RPC and payload schemas | `contract.ts` (`contract.ts:5-56`) | Zod wire schemas shared by server, host, and UI, including `MCP_ENV_VALUE_MAX_LENGTH` (`131,072`) |
| Hub machine skill homes | `MACHINE_SKILL_HOMES` (`host-skills.ts:14-25`) | Ordered machine folders scanned for missing hub skills; see [machine skill discovery](features/machine-skill-discovery.md) |
| Legacy skill home policies | `LOCATION_POLICY` and `LOCATION_PATH` (`skills.ts:108-143`) | `canon`, `link`, `native`, `own`, and `drop` policies for retained legacy scans; see [legacy machine skills](features/skills.md) |
| Excluded skill artifacts | `SKILL_JUNK_DIRS` and `SKILL_TAR_EXCLUDES` (`skill-tree.ts:12-21`) | Dependency, cache, and temp paths omitted from skill copies and tar archives |
| OpenCode providers | `CANONICAL_OPENCODE_PROVIDERS` and `STALE_OPENCODE_PROVIDERS` (`opencode.ts:10-23`) | Canonical and stale provider sets; see [OpenCode](features/opencode.md) |

## Localization and user-facing strings

- **Russian source keys, English dictionary:** User-facing text passes through `t()`, `tp()`, or `plural()` in `i18n.ts` using the Russian string as the key, with English translations stored in `EN` and bound via `setDictionary(EN)` (`i18n.ts:1-43`, `i18n.en.ts:1-13`, `server.ts:67-69`, `app.tsx:34-39`). Missing English entries fall back to the Russian key (`i18n.ts:31-34`).
- **Positional placeholders and plurals:** Dynamic substitutions use `{0}`, `{1}` in `tp()`, and counts use `plural()` with three Russian forms and two English forms (`i18n.ts:46-51`, `i18n.ts:150-160`).
- **Host diagnostics translated at display time:** Host errors and local-only reasons stay in Russian when emitted and pass through `translateDiagnostic()` when rendered (`normalize.ts:270-293`, `i18n.ts:133-144`).
- **Translation completeness check:** `tests/i18n.test.ts` scans `app.tsx`, `server.ts`, `i18n.ts`, `skills-page.tsx`, `skills-hub-service.ts`, and `settings-page.tsx` for Cyrillic `t()`, `tp()`, and `plural()` keys lacking entries in `EN` (`tests/i18n.test.ts:53-67`).
- **Split language state:** CLI and server output reads stored KV `"lang"`, whereas the UI resolves `uiLang` (`auto | ru | en`) through `resolveUiLang()` (`i18n.ts:54-88`, `i18n.ts:128-130`).

## Config-file safety and cross-platform rules

- **Backup and atomic write:** Every host config edit saves an adjacent `*.bak-bb-mcp-<timestamp>` copy (retaining the latest 5), preserves file mode, writes a temp file, and renames atomically (`host.ts:26`, `host.ts:220-248`, `host.ts:1162-1166`).
- **Partial merge, not full overwrite:** `mergeEntry` clears only controlled MCP keys and merges updates onto existing entries so agent-specific fields such as timeouts or `cwd` survive (`normalize.ts:195-202`, `host.ts:265`, `host.ts:1152`).
- **Format preservation:** Codex `config.toml` is edited textually by `toml-mcp.ts` so comments and unrelated tables survive (`toml-mcp.ts:1-3`, `host.ts:1150-1156`), while JSONC files containing comments are marked `writable: false` (`host.ts:204-211`).
- **No speculative file creation and no local rollout:** Agents with unconfirmed config paths are written only when the file already exists (`agents.ts:41-47`), and machine-bound MCP servers detected by `classifyLocal` are excluded from catalogue rollout (`normalize.ts:264-295`).
- **Secret masking:** `maskApiKey` redacts OpenCode API keys for display while keeping raw options only in server/host sync state (`opencode.ts:26-31`).
- **Windows compatibility:** `win32` stdio writes wrap `.cmd`/`.bat` shims via `wrapForWindows`, while `signature` and `classifyLocal` unwrap `cmd /c` (`platform.ts:44-45`, `normalize.ts:213-236`, `host.ts:1145-1149`); Git subprocesses force `-c core.autocrlf=false`, pin `C` locale environment variables, and search `PATHEXT` candidates (`skills-sync.ts:37-69`; see [gotchas](gotchas.md)).
