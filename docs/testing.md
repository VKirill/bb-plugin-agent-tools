---
title: Agent Tools testing
type: testing
created: 2026-11-21
updated: 2026-11-21
status: active
confidence: high
tags: [testing, node-test, fixtures, verification]
sources:
  - package.json
  - tsconfig.json
  - tests/runtime-imports.test.ts
  - tests/contract.test.ts
  - tests/i18n.test.ts
  - tests/ui-lang.test.ts
  - tests/normalize.test.ts
  - tests/toml-mcp.test.ts
  - tests/opencode.test.ts
  - tests/windows.test.ts
  - tests/skills.test.ts
  - tests/fanout.test.ts
  - tests/rollout.test.ts
  - tests/skill-tree.test.ts
  - tests/host-skills.test.ts
  - tests/hub-skills.test.ts
  - tests/hub-only.test.ts
  - tests/hub-only-broken.test.ts
  - tests/categories.test.ts
  - tests/classifier.test.ts
  - tests/card-writer.test.ts
  - tests/required-session-policy.test.ts
  - tests/skill-suggest.test.ts
  - tests/gemini.test.ts
  - tests/skill-dispatch.test.ts
---
# Agent Tools testing
The repository verifies TypeScript types with `tsc --noEmit` and runs 23 `node:test` suites directly against `.ts` sources using `node --experimental-strip-types`.

## Runner and scripts

| Script | Command | Scope and prerequisites |
|---|---|---|
| `typecheck` | `tsc --noEmit` | Type-checks `server.ts`, `app.tsx`, `components`, `lib`, and `hooks` (`package.json:78`, `tsconfig.json:24-30`) |
| `test` | `node --experimental-strip-types --test tests/*.test.ts` | Runs all 23 unit suites using Node's built-in test runner and `node:assert/strict` (`package.json:79`, `tests/contract.test.ts:1-2`) |
| `build` | `bb plugin build` | Builds the BB plugin bundle (`package.json:77`; see [deployment](deployment.md)) |

Suites that import runtime packages (`js-yaml`, `@get-bb/plugin-sdk`, or transitive module dependencies such as `tests/card-writer.test.ts`, `tests/categories.test.ts`, `tests/contract.test.ts`, `tests/hub-skills.test.ts`, `tests/skill-dispatch.test.ts`, and `tests/skill-suggest.test.ts`) require `npm ci` so `node_modules` is present (`package.json:46-50`, `tests/runtime-imports.test.ts:6-28`).

## Test suites by area

| Suite | Count | Coverage and evidence |
|---|---|---|
| `tests/runtime-imports.test.ts` | 2 | Enforces managed-install import boundary across root and `skill-suggest/*.ts` modules and checks `node:sqlite` availability (`tests/runtime-imports.test.ts:8-32`) |
| `tests/contract.test.ts` | 3 | Validates `hostScanSchema`, `applyOpSchema`, and `mcpServerSchema` limits (`131,072` char env values, `8,192` char HTTP headers) (`tests/contract.test.ts:19-74`) |
| `tests/i18n.test.ts` | 9 | Verifies `t()`, `tp()`, `plural()`, `translateDiagnostic()`, `languageFromLocale()`, and Cyrillic key coverage in `EN` (`tests/i18n.test.ts:13-107`) |
| `tests/ui-lang.test.ts` | 8 | Verifies `resolveUiLang()` precedence (`auto`, `ru`, `en`, `data-pk-lang`, Russifier chrome labels) and `isUiLangChoice()` (`tests/ui-lang.test.ts:13-61`) |
| `tests/normalize.test.ts` | 13 | Tests MCP dialect round-trips (`claude`, `opencode`, `antigravity`, `grok-toml`, `gemini`, `metamcp`), `sameServer()`, `mergeEntry()`, and legacy skill states (`tests/normalize.test.ts:5-60`) |
| `tests/toml-mcp.test.ts` | 4 | Tests Codex TOML `readServers()`, `upsertServer()`, and `removeServer()` text round-trips (`tests/toml-mcp.test.ts:28-68`) |
| `tests/opencode.test.ts` | 5 | Tests `maskApiKey()`, `parseOpenCodeText()`, `applyOpenCodeOps()`, `detectOpenCodeDrift()`, and `buildProviderRows()` (`tests/opencode.test.ts:13-60`) |
| `tests/windows.test.ts` | 11 | Tests `binCandidates()`, `isWindowsAbsPath()`, `unwrapShell()`, `needsCmdWrapper()`, `wrapForWindows()`, `classifyLocal()`, `classifyRole()`, `sameServer()`, `gitBinSearchDirs()`, and `execFileOutput()` (`tests/windows.test.ts:1-30`) |
| `tests/skills.test.ts` | 19 | Tests legacy home policies, state calculation, canon promotion, and BB 10 MiB / 1,000-file limit helpers (`tests/skills.test.ts:1-30`) |
| `tests/fanout.test.ts` | 18 | Tests `planFanOut()`, `planServerBbMirror()`, and `enrolledHostIsBbServer()` (`tests/fanout.test.ts:1-45`) |
| `tests/rollout.test.ts` | 19 | Tests `describeRollout()`, `countSkillsNotOnAllMachines()`, `selectFanOutHostIds()`, Git PATH/error clipping, and `callHostTimed()` deadlines (`tests/rollout.test.ts:3-45`) |
| `tests/skill-tree.test.ts` | 2 | Tests `measureBbTree()` junk/symlink reporting and `copySkillTree()` filtering (`tests/skill-tree.test.ts:21-48`) |
| `tests/host-skills.test.ts` | 5 | Tests `countSkillHomes()`, `cleanupSkillHomes()`, `packSkillDir()`, `unpackSkill()`, and OS-separator path checks in `listMachineSkills()` (`tests/host-skills.test.ts:27-107`) |
| `tests/hub-skills.test.ts` | 4 | Tests `publishArchive()`, `listHubSkills()`, `readHubSkill()`, `removeHubSkill()`, and `hubGitState()` against temp Git remotes (`tests/hub-skills.test.ts:8-45`) |
| `tests/hub-only.test.ts` | 4 | Tests `enforceHubOnly()` import-before-cleanup, blocking/transient failure isolation, and empty-machine marker writes (`tests/hub-only.test.ts:11-65`) |
| `tests/hub-only-broken.test.ts` | 3 | Tests `enforceHubOnly()`, `loadableHubNames()`, and `machineNotOnHub()` with blocking validation errors (`tests/hub-only-broken.test.ts:29-59`) |
| `tests/categories.test.ts` | 8 | Tests `seedTree()`, `ensurePath()`, `inferByFamily()`, `upsertAssignment()`, `unplacedSkills()`, category rename/remove, and `SKILL.md` metadata validation (`tests/categories.test.ts:22-91`) |
| `tests/classifier.test.ts` | 6 | Tests `SkillClassifier` thread reuse, 1-hour archival, retries, review queue fallback, and family placement (`tests/classifier.test.ts:1-35`) |
| `tests/card-writer.test.ts` | 1 | Tests `SkillCardWriter` re-spawning a thread when the kept thread rejects messages (`tests/card-writer.test.ts:6-40`) |
| `tests/required-session-policy.test.ts` | 3 | Tests `requiredSessionPolicySpawnField()` for `claude-code`, `acp-cursor`, and unsupported/missing core APIs (`tests/required-session-policy.test.ts:15-49`) |
| `tests/skill-suggest.test.ts` | 11 | Tests two-pass Jev chunking, gate thresholds, exclusions, card helpers, LRU caching, and sorted payloads (`tests/skill-suggest.test.ts:24-45`) |
| `tests/gemini.test.ts` | 1 | Tests `geminiBody()` JSON schema construction and `createGeminiClient()` answer mapping (`tests/gemini.test.ts:11-23`) |
| `tests/skill-dispatch.test.ts` | 15 | Tests `SkillDispatchInjector` wait/proceed hooks, queue updates, 8 s timeout pass-through, child-thread skipping, and 6 h memory (`tests/skill-dispatch.test.ts:18-45`) |

## Fixtures and isolation patterns

- **Temporary homes and cleanup:** Filesystem suites allocate isolated directories via `mkdtempSync` or `mkdtemp` under `os.tmpdir()`; `tests/hub-skills.test.ts` overrides `process.env.HOME` before importing `hub-skills.ts` so backups never touch the developer home (`tests/host-skills.test.ts:15`, `tests/hub-skills.test.ts:8`, `tests/skill-tree.test.ts:9-47`).
- **Real Git and tar binaries in hub tests:** `tests/hub-skills.test.ts` creates bare Git remotes with `execFileSync("git", ...)` and archives fixtures with `tar` (`tests/hub-skills.test.ts:12-41`).
- **Cross-platform path assertions:** Host path checks construct expected suffixes with `path.join` so Windows native paths pass alongside POSIX paths (`tests/host-skills.test.ts:105`).
- **Injected fakes instead of live hosts or LLMs:** Orchestration, hook, and scoring suites inject in-memory doubles (`HubOnlyDeps`, `FakeJev`, `InjectorDeps`, and mocked `fetchImpl`) rather than hitting live BB hosts or external model APIs (`tests/hub-only.test.ts:11-57`, `tests/skill-suggest.test.ts:24-34`, `tests/skill-dispatch.test.ts:18-41`, `tests/gemini.test.ts:17-19`).

## Live verification

Unit suites cover pure logic, contracts, and temp-directory host/hub operations without a live BB daemon. Runtime verification builds and reloads the plugin and exercises `bb tools status`, `bb tools plan`, `bb tools scan --json`, and the catalog UI ([deployment](deployment.md)).
