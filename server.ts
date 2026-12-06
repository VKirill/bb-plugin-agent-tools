// bb-plugin-agent-tools — MCP servers and skills of every BB machine in one place.
//
// The plugin scans each enrolled machine over host RPC, normalizes what every
// installed CLI agent has configured, compares it against the catalogue (the
// desired state kept here), and can roll the difference back out.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AGENTS, AGENT_BY_KIND, EXTRA_CLI_BINS, supportsDisable } from "./agents";
import {
  hostContract,
  probeResultSchema,
  catalogEntrySchema,
  mcpServerSchema,
  pendingSchema,
  detectedAgentSchema,
  skillsScanSchema,
  cliPluginItemSchema,
  openCodeOverviewSchema,
  openCodeOpSchema,
  openCodeModelItemSchema,
  type ApplyOp,
  type CatalogEntry,
  type DetectedAgent,
  type HostScan,
  type McpServer,
  type Pending,
  type SkillsScan,
  type OpenCodeScan,
  type HostCliPluginsScan,
  type CliPluginItem,
  type OpenCodeOverview,
  type OpenCodeOp,
  type OpenCodeModelItem,
  skillBackupSchema,
} from "./contract";
import { classifyLocal, classifyRole, fromDialect, sameServer } from "./normalize";
import { bbInjectBytes, bbInjectTooHeavy, classifyCanonHostStates, computeSkillRows, effectiveCanonStamp, locationPath, planPromoteToCanon, planServerBbMirror } from "./skills";
import {
  bbServerSkillsDir,
  canonSkillsDir,
  extractSkillArchive,
  isSafeSkillName,
  mirrorSkillFromCanon,
  scanSkillHome,
} from "./skills-server";
import {
  setLang,
  setDictionary,
  t,
  tp,
  plural,
  isLang,
  isUiLangChoice,
  describeRollout,
  countSkillsNotOnAllMachines,
  selectFanOutHostIds,
  SKILLS_HOST_CALL_TIMEOUT_MS,
  partitionSkillHosts,
  hostCallFailureReason,
  disconnectedHostError,
  callHostTimed,
  translateDiagnostic,
  type Lang,
  type UiLangChoice,
} from "./i18n";

import { EN } from "./i18n.en";

setDictionary(EN);

import {
  buildProviderRows,
  detectOpenCodeDrift,
  CANONICAL_OPENCODE_PROVIDERS,
  STALE_OPENCODE_PROVIDERS,
} from "./opencode";
import { readFile } from "node:fs/promises";
import { createSkillsHubService, skillsRpcContract, SKILLS_CLI_USAGE } from "./skills-hub-service.ts";
import { DEFAULT_EXCLUDE } from "./skill-suggest/suggest.ts";
import { homedir } from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";

/** Поддержка ~ в путях CLI-команды. */
function expandHome(value: string): string {
  return value.startsWith("~/") ? homedir() + value.slice(1) : value;
}
import { fetchGateway, type GatewayType, type MetaMcpNamespace } from "./metamcp";

const CHANGED = "mcp-changed";
const SWEEP_CRON = "13 * * * *";

const hostViewSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  status: z.string(),
  hostname: z.string(),
  platform: z.string(),
  scannedAt: z.number().nullable(),
  error: z.string().nullable(),
  agents: z.array(
    detectedAgentSchema.extend({
      /** Whether BB itself can run threads on this CLI. */
      bridged: z.boolean(),
      /** Id провайдера BB для официальной иконки CLI, если такой провайдер есть. */
      providerId: z.string().nullable(),
      /** Whether the catalogue may write to this agent on this machine. */
      manageable: z.boolean(),
    }),
  ),
  otherClis: z.array(z.object({ bin: z.string(), path: z.string() })),
});
export type HostView = z.infer<typeof hostViewSchema>;

const driftSchema = z.object({
  hostId: z.string(),
  kind: z.string(),
  name: z.string(),
  state: z.enum(["missing", "different"]),
});
export type Drift = z.infer<typeof driftSchema>;

const metamcpSchema = z.object({
  namespace: z.string(),
  url: z.string(),
  error: z.string().nullable(),
  fetchedAt: z.number(),
  provider: z.enum(["mcphub", "metamcp"]).optional(),
  servers: z.array(
    z.object({
      name: z.string(),
      tools: z.number(),
      status: z.enum(["connected", "disconnected", "disabled"]).optional(),
      enabled: z.boolean().optional(),
      error: z.string().nullable().optional(),
    }),
  ),
});

const gatewaySettingsSchema = z.object({
  type: z.enum(["auto", "mcphub", "metamcp"]),
  url: z.string(),
  keySet: z.boolean(),
  keyEnv: z.string(),
  namespaces: z.string(),
  envSecrets: z.array(z.object({ name: z.string(), service: z.string() })).max(2000).nullable(),
});

const probeViewSchema = probeResultSchema.extend({ hostId: z.string() });
export type ProbeView = z.infer<typeof probeViewSchema>;

const overviewSchema = z.object({
  /** Последняя живая проверка: заполняется только по явной команде. */
  probes: z.array(probeViewSchema).max(400),
  hosts: z.array(hostViewSchema),
  catalog: z.array(catalogEntrySchema),
  pending: z.array(pendingSchema),
  ignored: z.array(z.string()),
  drift: z.array(driftSchema),
  metamcp: z.array(metamcpSchema),
  autoSync: z.boolean(),
  /** Раскатка канона скиллов по домам CLI в часовом обходе. */
  skillsFanOutAuto: z.boolean(),
  /** Язык интерфейса плагина: им же отвечает CLI. */
  lang: z.enum(["ru", "en"]),
  /** Язык страниц плагина: auto следует за BB (Русификатор, Pokecut), ru/en — явно. */
  uiLang: z.enum(["auto", "ru", "en"]),
  lastScanAt: z.number().nullable(),
  lastSyncAt: z.number().nullable(),
  skills: z.array(
    z.object({
      hostId: z.string(),
      hostName: z.string(),
      canonicalPath: z.string(),
      canonHasGit: z.boolean().default(false),
      rows: z.array(
        z.object({
          name: z.string(),
          locationId: z.string(),
          state: z.string(),
          hash: z.string().nullable(),
          mtime: z.number().nullable(),
          canonicalMtime: z.number().nullable(),
        }),
      ),
    }),
  ),
  /** Сводка канона: строка на скилл, колонка на машину — видно паритет целиком. */
  skillCanon: z.array(
    z.object({
      name: z.string(),
      /** Скилл и так отдаёт плагин-маркетплейс хотя бы на одной машине. */
      fromPlugin: z.boolean(),
      hosts: z.array(
        z.object({
          hostId: z.string(),
          /** same — как у всех; newer — свежее; stale — устарел; differs — разошлись без даты; missing — нет. */
          state: z.enum(["same", "differs", "missing", "newer", "stale"]),
          /** Где лежит копия помимо канона: дома CLI, куда раскатано. */
          homes: z.array(z.string()),
          mtime: z.number().nullable(),
          /** Размер дерева, которое BB попытается подставить в `$` (дом BB, иначе канон). */
          bytes: z.number().default(0),
        }),
      ),
      /** Хотя бы на одной машине дерево больше 10 МБ — BB не примет скилл в `$`. */
      tooHeavy: z.boolean().default(false),
    }),
  ),
  skillsPending: z.array(
    z.object({
      hostId: z.string(),
      hostName: z.string(),
      locationId: z.string(),
      name: z.string(),
    }),
  ),
  plugins: z.array(cliPluginItemSchema),
  opencode: openCodeOverviewSchema,
  badge: z.number(),
});
export type Overview = z.infer<typeof overviewSchema>;

const planSchema = z.object({
  operations: z.array(
    z.object({
      hostId: z.string(),
      hostName: z.string(),
      kind: z.string(),
      action: z.enum(["upsert", "remove"]),
      name: z.string(),
      reason: z.enum(["missing", "different", "manual"]),
    }),
  ),
});

export const rpcContract = defineRpcContract({
  ...skillsRpcContract,
  overview: { input: z.null(), output: overviewSchema },
  rescan: { input: z.object({ hostId: z.string().nullable() }), output: overviewSchema },
  adopt: {
    input: z.object({
      names: z.array(z.string()).min(1).max(100),
      scope: z.enum(["global", "local-only"]).nullable(),
    }),
    output: overviewSchema,
  },
  ignore: { input: z.object({ names: z.array(z.string()).min(1).max(100) }), output: overviewSchema },
  unignore: { input: z.object({ names: z.array(z.string()).min(1).max(100) }), output: overviewSchema },
  catalog_update: {
    input: z.object({
      name: z.string(),
      scope: z.enum(["global", "local-only"]).nullable(),
      targets: z.array(z.string()).max(32).nullable(),
      spec: mcpServerSchema.nullable(),
    }),
    output: overviewSchema,
  },
  catalog_remove: { input: z.object({ name: z.string() }), output: overviewSchema },
  purge: {
    input: z.object({
      name: z.string(),
      hostId: z.string().nullable(),
      /** Also strip the server from gateway configs such as MetaMCP's own list. */
      includeGateways: z.boolean().default(false),
      dryRun: z.boolean().default(false),
    }),
    output: z.object({
      removed: z.number(),
      failed: z.number(),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  plan: { input: z.object({ hostId: z.string().nullable() }), output: planSchema },
  sync: {
    input: z.object({
      hostId: z.string().nullable(),
      dryRun: z.boolean(),
      includeDifferent: z.boolean(),
    }),
    output: z.object({
      applied: z.number(),
      failed: z.number(),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  set_auto_sync: { input: z.object({ enabled: z.boolean() }), output: overviewSchema },
  set_skills_fanout_auto: { input: z.object({ enabled: z.boolean() }), output: overviewSchema },
  probe: {
    input: z.object({ hostId: z.string().nullable(), name: z.string().nullable() }),
    output: z.object({
      checked: z.number(),
      failed: z.number(),
      overview: overviewSchema,
    }),
  },
  set_server_enabled: {
    input: z.object({
      name: z.string(),
      hostId: z.string().nullable(),
      enabled: z.boolean(),
    }),
    output: z.object({
      changed: z.number(),
      skipped: z.number(),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  gateway_add: {
    input: z.object({
      hostId: z.string().min(1),
      /** JSON вида {"mcpServers": {...}} или просто карта имён → запись. */
      text: z.string().min(2).max(65_536),
    }),
    output: z.object({
      added: z.number(),
      replaced: z.array(z.string()).max(100),
      backups: z.array(z.string()).max(64),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  skill_adopt: {
    input: z.object({
      hostId: z.string().min(1),
      locationId: z.string().min(1),
      name: z.string().min(1).max(120),
      mode: z.enum(["adopt", "link", "take", "delete", "unlink"]),
    }),
    output: overviewSchema,
  },
  skill_adopt_bulk: {
    input: z.object({
      ops: z
        .array(
          z.object({
            hostId: z.string(),
            locationId: z.string(),
            name: z.string(),
            mode: z.enum(["adopt", "link", "take", "delete", "unlink"]),
          }),
        )
        .max(200),
    }),
    output: z.object({
      changed: z.number(),
      failed: z.number(),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  /** Раскатка канона по домам CLI на машинах: ссылки, зеркало BB, архив. */
  /** Переключить язык интерфейса плагина и его CLI. */
  set_language: {
    input: z.object({ lang: z.enum(["ru", "en"]) }),
    output: overviewSchema,
  },
  /** Язык страниц плагина (auto / ru / en); отдельно от языка CLI. */
  ui_language_set: {
    input: z.object({ choice: z.enum(["auto", "ru", "en"]) }),
    output: z.object({ choice: z.enum(["auto", "ru", "en"]) }),
  },
  skills_fanout: {
    input: z.object({ hostId: z.string().nullable(), dryRun: z.boolean().default(false) }),
    output: z.object({
      applied: z.number(),
      failed: z.number(),
      promoted: z.number(),
      promoteFailed: z.number(),
      ops: z
        .array(
          z.object({
            hostId: z.string(),
            hostName: z.string(),
            kind: z.enum(["link", "mirror", "drop", "pull", "retire"]),
            locationId: z.string(),
            name: z.string(),
            reason: z.string(),
            ok: z.boolean(),
            error: z.string().nullable(),
          }),
        )
        .max(500),
      skippedByPlugin: z.array(z.string()).max(500),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  /** Архив снимков скиллов по машинам. */
  skills_backups: {
    input: z.object({ hostId: z.string().nullable() }),
    output: z.object({
      backups: z
        .array(skillBackupSchema.extend({ hostId: z.string(), hostName: z.string() }))
        .max(1000),
      errors: z.array(z.string()).max(100),
    }),
  },
  /** Вернуть снимок в канон на машине. */
  skills_backup_restore: {
    input: z.object({ hostId: z.string().min(1), id: z.string().min(1).max(300) }),
    output: z.object({
      ok: z.boolean(),
      message: z.string().max(600).nullable(),
      overview: overviewSchema,
    }),
  },
  opencode_sync: {
    input: z.object({
      sourceHostId: z.string().nullable(),
      targetHostId: z.string().nullable(),
      syncProviders: z.boolean().default(true),
      syncModels: z.boolean().default(true),
      syncEnabled: z.boolean().default(true),
      dryRun: z.boolean().default(false),
    }),
    output: z.object({
      synced: z.number(),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  opencode_clean: {
    input: z.object({
      hostId: z.string().nullable(),
      providerIds: z.array(z.string()).optional(),
      dryRun: z.boolean().default(false),
    }),
    output: z.object({
      removed: z.number(),
      errors: z.array(z.string()).max(100),
      overview: overviewSchema,
    }),
  },
  opencode_apply: {
    input: z.object({
      hostId: z.string(),
      ops: z.array(openCodeOpSchema).max(100),
      dryRun: z.boolean().default(false),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      overview: overviewSchema,
    }),
  },
  opencode_set_default_model: {
    input: z.object({
      modelId: z.string(),
      smallModelId: z.string().optional(),
      /** Ignored: BB remembers its default model itself. Kept for old clients. */
      setAsBbDefault: z.boolean().optional(),
      setAsOpenCodeDefault: z.boolean().default(true),
    }),
    output: z.object({
      ok: z.boolean(),
      updatedHosts: z.number(),
      overview: overviewSchema,
    }),
  },
  gateway_settings: {
    input: z.null(),
    output: gatewaySettingsSchema,
  },
  gateway_settings_set: {
    input: z.object({
      type: z.enum(["auto", "mcphub", "metamcp"]).optional(),
      url: z.string().max(1000).optional(),
      apiKey: z.string().max(1000).optional(),
      apiKeyEnv: z.string().max(200).optional(),
      namespaces: z.string().max(1000).optional(),
    }),
    output: gatewaySettingsSchema,
  },
});

interface Snapshot {
  hostId: string;
  hostName: string;
  scan: HostScan | null;
  error: string | null;
  at: number;
}

interface SkillsSnapshot {
  hostId: string;
  hostName: string;
  scan: SkillsScan;
  at: number;
}

interface OpenCodeSnapshot {
  hostId: string;
  hostName: string;
  scan: OpenCodeScan | null;
  at: number;
}

interface HostPluginsSnapshot {
  hostId: string;
  hostName: string;
  scan: HostCliPluginsScan | null;
  at: number;
}

export default async function plugin(bb: BbPluginApi) {
  // CLI and server-generated labels use KV because setting labels
  // are declared before their values can be read. New installations default to
  // English; an explicit stored choice is retained.
  const storedLang = await bb.storage.kv.get<string>("lang");
  let currentLang: Lang = isLang(storedLang) ? storedLang : "en";
  setLang(currentLang);

  const settings = bb.settings.define({
    metamcpType: {
      type: "string",
      label: t("Шлюз MCP: тип"),
      description: t("auto — определить автоматически, mcphub — MCPHub, metamcp — старый MetaMCP."),
      default: "auto",
    },
    metamcpUrl: {
      type: "string",
      label: t("Шлюз MCP (MCPHub / MetaMCP): адрес"),
      description: t("Например http://10.8.0.1:12009 или https://metamcp.example.com — каталог покажет серверы за шлюзом."),
      default: "",
    },
    metamcpApiKey: {
      type: "string",
      label: t("Шлюз MCP: API-ключ"),
      description: t("Ключ MCPHub (mcphub_…) или MetaMCP (sk_mt_…)."),
      secret: true,
      default: "",
    },
    metamcpApiKeyEnv: {
      type: "string",
      label: t("Шлюз MCP: ключ из Env Catalog"),
      description: t("Имя записи в Env Catalog (например MCPHUB_API_KEY). Используется, если ключ не вписан вручную."),
      default: "",
    },
    metamcpNamespaces: {
      type: "string",
      label: t("Шлюз MCP: группы или namespace'ы"),
      description: t("Для MCPHub можно оставить пустым (покажет все серверы) или указать группы через запятую. Для MetaMCP — namespace'ы (по умолчанию secondary)."),
      default: "secondary",
    },
    skillsClassifierProvider: {
      type: "string",
      label: t("Навыки: провайдер классификатора"),
      description: t("Провайдер BB для скрытого треда, который раскладывает новые навыки по категориям."),
      default: "claude-code",
    },
    skillsClassifierModel: {
      type: "string",
      label: t("Навыки: модель классификатора"),
      description: t("Модель для раскладки навыков по категориям. Подходит быстрая и недорогая."),
      default: "claude-haiku-5-5",
    },
    skillsClassifierAuto: {
      type: "boolean",
      label: t("Навыки: раскладывать новые автоматически"),
      description: t("Раз в час новые навыки без категории уходят классификатору. Выключено — только по кнопке «Разложить новые»."),
      default: true,
    },
    skillsHubOnly: {
      type: "boolean",
      label: t("Навыки: только на хабе (экспериментально)"),
      description: t("Плагин сам держит папки навыков CLI на всех машинах пустыми: раз в час переносит на хаб навыки, которых там нет, и убирает копии в архив на той же машине. Навыки приходят в сессии только с хаба BB. Выключено — машины не трогаются."),
      default: false,
    },
    skillsClassifierProjectId: {
      type: "string",
      label: t("Навыки: проект для треда классификатора"),
      description: t("ID проекта BB. Пусто — личный проект."),
      default: "",
    },
    skillsSuggestEngine: {
      type: "string",
      label: t("Подбор навыков: модель-подборщик"),
      description: t("jev — TypeSafe Jev, gemini — Google Gemini. Ключ и модель задаются отдельно для каждого."),
      default: "jev",
    },
    jevApiKey: {
      type: "string",
      label: t("Подбор навыков: ключ TypeSafe (Jev)"),
      description: t("Секретный ключ API TypeSafe. Пусто — подбор на ход не вызывается, skills_find ищет по словам."),
      secret: true,
      default: "",
    },
    jevModel: {
      type: "string",
      label: t("Подбор навыков: модель Jev"),
      description: t("Идентификатор модели System One, например jev-1.14.0."),
      default: "jev-1.14.0",
    },
    geminiApiKey: {
      type: "string",
      label: t("Подбор навыков: ключ Google Gemini"),
      description: t("Ключ Gemini API из Google AI Studio. Нужен, если подборщик — gemini."),
      secret: true,
      default: "",
    },
    jevApiKeyEnv: {
      type: "string",
      label: t("Подбор навыков: ключ Jev из Env Catalog"),
      description: t("Имя записи в Env Catalog. Используется, если ключ не вписан вручную."),
      default: "",
    },
    geminiApiKeyEnv: {
      type: "string",
      label: t("Подбор навыков: ключ Gemini из Env Catalog"),
      description: t("Имя записи в Env Catalog. Используется, если ключ не вписан вручную."),
      default: "",
    },
    geminiModel: {
      type: "string",
      label: t("Подбор навыков: модель Gemini"),
      description: t("Идентификатор модели Gemini, например gemini-3.5-flash-lite."),
      default: "gemini-3.5-flash-lite",
    },
    skillsSuggestTools: {
      type: "boolean",
      label: t("Подбор навыков: инструменты skills_find и skill_read"),
      description: t("В обычных тредах агенту доступны поиск и чтение навыков хаба. Выключено по умолчанию, пока подбор проходит теневую проверку."),
      default: false,
    },
    skillsSuggestInject: {
      type: "boolean",
      label: t("Подбор навыков: подсказка в каждом ходе"),
      description: t("Перед отправкой сообщения пользователя агенту выбранная модель подбирает навык и добавляет скрытую для чата подсказку. Работает с любым провайдером BB. Ход начинается на 1–3 секунды позже, над полем ввода на миг появляется строка очереди. Нужен ключ выбранной модели."),
      default: false,
    },
    skillsSuggestGate: {
      type: "string",
      label: t("Подбор навыков: порог «нужен ли навык»"),
      description: t("Число от 0 до 1. Ниже порога навык не предлагается."),
      default: "0.6",
    },
    skillsSuggestFits: {
      type: "string",
      label: t("Подбор навыков: порог «навык подходит»"),
      description: t("Число от 0 до 1. Ниже порога выбранный навык считается неподходящим."),
      default: "0.5",
    },
    skillsSuggestExclude: {
      type: "string",
      label: t("Подбор навыков: никогда не предлагать"),
      description: t("Имена через запятую. Эти навыки агент читает по правилам, их не предлагаем."),
      default: DEFAULT_EXCLUDE.join(", "),
    },
  });
  // Настройки читаем в момент использования, а не один раз при старте: иначе
  //новый ключ, вписанный в интерфейсе, начинал работать только после перезагрузки.
  const readConfig = () => settings.get();
  /** Stored page-language choice; missing or invalid KV reads as auto. */
  const readUiLangChoice = async (): Promise<UiLangChoice> => {
    const stored = await bb.storage.kv.get<string>("uiLang");
    return isUiLangChoice(stored) ? stored : "auto";
  };
  // The skills canon moved to the BB hub (0.2.9). The machine-canon code below
  // stays for old CLI calls but never runs on its own and never writes.
  const LEGACY_SKILLS = { fanOutAuto: false, pluginNames: true } as const;
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const skillsHub = createSkillsHubService(bb, host as unknown as Parameters<typeof createSkillsHubService>[1], async () => {
    const config = await readConfig();
    return {
      classifierProvider: config.skillsClassifierProvider.trim() || "claude-code",
      classifierModel: config.skillsClassifierModel.trim(),
      classifierProjectId: config.skillsClassifierProjectId,
      classifierAuto: config.skillsClassifierAuto,
      hubOnly: config.skillsHubOnly,
      skillsSuggestEngine: config.skillsSuggestEngine,
      jevApiKey: config.jevApiKey,
      jevModel: config.jevModel,
      geminiApiKey: config.geminiApiKey,
      geminiModel: config.geminiModel,
      jevApiKeyEnv: config.jevApiKeyEnv,
      geminiApiKeyEnv: config.geminiApiKeyEnv,
      skillsSuggestTools: config.skillsSuggestTools,
      skillsSuggestInject: config.skillsSuggestInject,
      skillsSuggestGate: config.skillsSuggestGate,
      skillsSuggestFits: config.skillsSuggestFits,
      skillsSuggestExclude: config.skillsSuggestExclude,
    };
  }, async (patch) => {
    await settings.experimental_set(patch);
  });
  // Only the classifier's hidden threads get the category tools; every other
  // thread keeps this plugin's skill as before.
  bb.agents.configure((context) => {
    const special = skillsHub.configureThread(context.pluginMetadata);
    if (special !== null) return { tools: special.tools, skills: [], instructions: special.instructions };
    return { tools: skillsHub.publicTools(), skills: ["agent-tools"] };
  });

  // ---------------------------------------------------------------- storage
  const readCatalog = async (): Promise<CatalogEntry[]> =>
    (await bb.storage.kv.get<CatalogEntry[]>("catalog")) ?? [];
  const writeCatalog = (entries: CatalogEntry[]) => bb.storage.kv.set("catalog", entries);
  const readIgnored = async (): Promise<string[]> =>
    (await bb.storage.kv.get<string[]>("ignored")) ?? [];
  const readAutoSync = async (): Promise<boolean> =>
    (await bb.storage.kv.get<boolean>("autoSync")) ?? false;
  const readProbes = async (): Promise<ProbeView[]> =>
    (await bb.storage.kv.get<ProbeView[]>("probes")) ?? [];

  async function readSnapshots(): Promise<Snapshot[]> {
    const keys = await bb.storage.kv.list("snapshot:");
    const found: Snapshot[] = [];
    for (const key of keys) {
      const value = await bb.storage.kv.get<Snapshot>(key);
      if (value !== null && value !== undefined) found.push(value);
    }
    return found;
  }

  // ------------------------------------------------------------------ scan
  async function scanHost(hostId: string, hostName: string): Promise<Snapshot> {
    const snapshot: Snapshot = { hostId, hostName, scan: null, error: null, at: Date.now() };
    try {
      snapshot.scan = await host.call("scan", {}, { hostId });
    } catch (cause) {
      snapshot.error = cause instanceof Error ? cause.message : String(cause);
    }
    await bb.storage.kv.set(`snapshot:${hostId}`, snapshot);
    return snapshot;
  }

  async function scanAll(only: string | null, skipHostIds: readonly string[] = []): Promise<void> {
    const hosts = await bb.sdk.hosts.list();
    const skip = new Set(skipHostIds);
    const targets = hosts.filter(
      (candidate) =>
        (only === null || candidate.id === only) &&
        candidate.status === "connected" &&
        !skip.has(candidate.id),
    );
    await Promise.all(targets.map((machine) => scanHost(machine.id, machine.name)));
    // Скиллы сканируются тем же обходом: это дешёвый readdir по нескольким папкам.
    await Promise.all(
      targets.map(async (machine) => {
        try {
          const scan = await host.call("skills_scan", {}, { hostId: machine.id });
          await bb.storage.kv.set(`skills:${machine.id}`, { hostId: machine.id, hostName: machine.name, scan, at: Date.now() });
        } catch (cause) {
          bb.log.info(`skills scan failed on ${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }),
    );
    // OpenCode: модели и провайдеры
    await Promise.all(
      targets.map(async (machine) => {
        try {
          const scan = await host.call("opencode_scan", {}, { hostId: machine.id });
          await bb.storage.kv.set(`opencode:${machine.id}`, { hostId: machine.id, hostName: machine.name, scan, at: Date.now() });
        } catch (cause) {
          bb.log.info(`opencode scan failed on ${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }),
    );
    // Плагины на хостах
    await Promise.all(
      targets.map(async (machine) => {
        try {
          const scan = await host.call("plugins_scan", {}, { hostId: machine.id });
          await bb.storage.kv.set(`plugins:${machine.id}`, { hostId: machine.id, hostName: machine.name, scan, at: Date.now() });
        } catch (cause) {
          bb.log.info(`plugins scan failed on ${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }),
    );
    await bb.storage.kv.set("lastScanAt", Date.now());
  }

  async function readSkillsSnapshots(): Promise<SkillsSnapshot[]> {
    const keys = await bb.storage.kv.list("skills:");
    const found: SkillsSnapshot[] = [];
    for (const key of keys) {
      const value = await bb.storage.kv.get<SkillsSnapshot>(key);
      if (value !== null && value !== undefined) found.push(value);
    }
    return found;
  }

  async function readOpenCodeSnapshots(): Promise<OpenCodeSnapshot[]> {
    const keys = await bb.storage.kv.list("opencode:");
    const found: OpenCodeSnapshot[] = [];
    for (const key of keys) {
      const value = await bb.storage.kv.get<OpenCodeSnapshot>(key);
      if (value !== null && value !== undefined) found.push(value);
    }
    return found;
  }

  async function readPluginsSnapshots(): Promise<HostPluginsSnapshot[]> {
    const keys = await bb.storage.kv.list("plugins:");
    const found: HostPluginsSnapshot[] = [];
    for (const key of keys) {
      const value = await bb.storage.kv.get<HostPluginsSnapshot>(key);
      if (value !== null && value !== undefined) found.push(value);
    }
    return found;
  }

  // ------------------------------------------------------------- metamcp / mcphub
  const ENV_CATALOG_PLUGIN = "env-catalog";
  const GATEWAY_ENV_TTL_MS = 10 * 60_000;
  const gatewayEnvValueSchema = z.object({ value: z.string().nullable() });
  const gatewayEnvListSchema = z.object({
    variables: z.array(z.object({ name: z.string(), kind: z.string(), service: z.string().nullable().optional() })),
  });
  const gatewayEnvKeys = new Map<string, { at: number; value: string }>();

  function parseGatewayType(raw: string): GatewayType {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "mcphub" || normalized === "metamcp") return normalized;
    return "auto";
  }

  async function readGatewayEnvKey(name: string): Promise<string> {
    const hit = gatewayEnvKeys.get(name);
    if (hit !== undefined && Date.now() - hit.at < GATEWAY_ENV_TTL_MS) return hit.value;
    const read = await bb.sdk.plugins
      .callRpc({
        pluginId: ENV_CATALOG_PLUGIN,
        method: "env_get_value",
        input: { name },
        outputSchema: gatewayEnvValueSchema,
      })
      .then((record) => (record.value ?? "").trim())
      .catch((cause: unknown) => {
        bb.log.warn(`gateway: Env Catalog ${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
        return "";
      });
    gatewayEnvKeys.set(name, { at: Date.now(), value: read });
    return read;
  }

  async function listGatewayEnvSecrets(): Promise<Array<{ name: string; service: string }> | null> {
    try {
      const list = await bb.sdk.plugins.callRpc({
        pluginId: ENV_CATALOG_PLUGIN,
        method: "env_list",
        input: { kind: "secret" },
        outputSchema: gatewayEnvListSchema,
      });
      return list.variables
        .map((item) => ({ name: item.name, service: item.service ?? "" }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return null;
    }
  }

  async function gatewaySettingsView() {
    const current = await readConfig();
    return {
      type: parseGatewayType(current.metamcpType),
      url: current.metamcpUrl,
      keySet: current.metamcpApiKey.trim() !== "",
      keyEnv: current.metamcpApiKeyEnv,
      namespaces: current.metamcpNamespaces,
      envSecrets: await listGatewayEnvSecrets(),
    };
  }

  // Cached in storage so the gateway stays on screen across plugin reloads.
  let metamcpCache: MetaMcpNamespace[] =
    (await bb.storage.kv.get<MetaMcpNamespace[]>("metamcp")) ?? [];
  async function refreshMetaMcp(): Promise<MetaMcpNamespace[]> {
    const current = await readConfig();
    const url = current.metamcpUrl.trim();
    const typedKey = current.metamcpApiKey.trim();
    const envName = current.metamcpApiKeyEnv.trim();
    const key = typedKey !== "" ? typedKey : envName !== "" ? await readGatewayEnvKey(envName) : "";
    if (url === "" || key === "") {
      metamcpCache = [];
      await bb.storage.kv.set("metamcp", metamcpCache);
      return metamcpCache;
    }
    const namespaces = current.metamcpNamespaces
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
    const provider = parseGatewayType(current.metamcpType);
    metamcpCache = await fetchGateway(url, namespaces, key, undefined, { provider });
    await bb.storage.kv.set("metamcp", metamcpCache);
    return metamcpCache;
  }

  // ---------------------------------------------------------------- model
  /**
   * An agent the catalogue may manage: installed, writable, and either it
   * already has a config file or its config path is a confirmed one — the
   * plugin never creates a file at a guessed path.
   */
  function isManageable(agent: DetectedAgent): boolean {
    if (!agent.installed || agent.gateway || !agent.writable) return false;
    return agent.configExists || AGENT_BY_KIND.get(agent.kind)?.confirmedPath === true;
  }

  function managedAgents(scan: HostScan) {
    return scan.agents.filter(isManageable);
  }

  function wantsHere(entry: CatalogEntry, kind: string): boolean {
    if (entry.scope !== "global") return false;
    return entry.targets.length === 0 || entry.targets.includes(kind);
  }

  function computeDrift(snapshots: readonly Snapshot[], catalog: readonly CatalogEntry[]): Drift[] {
    const drift: Drift[] = [];
    for (const snapshot of snapshots) {
      if (snapshot.scan === null) continue;
      for (const agent of managedAgents(snapshot.scan)) {
        for (const entry of catalog) {
          if (!wantsHere(entry, agent.kind)) continue;
          const present = agent.servers.find((server) => server.name === entry.name);
          if (present === undefined) {
            drift.push({ hostId: snapshot.hostId, kind: agent.kind, name: entry.name, state: "missing" });
          } else if (!sameServer(present, entry.spec)) {
            drift.push({ hostId: snapshot.hostId, kind: agent.kind, name: entry.name, state: "different" });
          }
        }
      }
    }
    return drift;
  }

  function computePending(
    snapshots: readonly Snapshot[],
    catalog: readonly CatalogEntry[],
    ignored: readonly string[],
  ): Pending[] {
    const known = new Set(catalog.map((entry) => entry.name));
    const skip = new Set(ignored);
    const seen = new Map<string, Pending>();
    for (const snapshot of snapshots) {
      if (snapshot.scan === null) continue;
      for (const agent of snapshot.scan.agents) {
        if (!agent.installed) continue;
        for (const server of agent.servers) {
          if (known.has(server.name) || skip.has(server.name)) continue;
          const occurrence = {
            hostId: snapshot.hostId,
            hostName: snapshot.hostName,
            kind: agent.kind,
            disabled: server.disabled === true,
            togglable: supportsDisable(agent.kind),
          };
          // Один сервер живёт на нескольких машинах — копим все места, а не первое.
          const existing = seen.get(server.name);
          if (existing !== undefined) {
            existing.occurrences.push(occurrence);
            continue;
          }
          const local = classifyLocal(server);
          seen.set(server.name, {
            name: server.name,
            spec: server,
            hostId: snapshot.hostId,
            hostName: snapshot.hostName,
            kind: agent.kind,
            occurrences: [occurrence],
            localOnly: local.localOnly,
            role: classifyRole(server),
            reason: local.reason,
            firstSeenAt: snapshot.at,
          });
        }
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // The model BB preselects for OpenCode chats, read through the SDK: the most
  // common model among projects whose remembered provider is OpenCode. BB
  // remembers it itself when a chat is started from the composer; the plugin
  // never opens BB's database.
  async function getBbPreselectedModel(): Promise<string | null> {
    try {
      const projects = await bb.sdk.projects.list();
      const defaults = await Promise.all(
        projects.map((p) =>
          bb.sdk.projects.defaultExecutionOptions({ projectId: p.id }).catch(() => null),
        ),
      );
      const counts = new Map<string, number>();
      for (const d of defaults) {
        if (d?.providerId === "acp-opencode" && d.model) counts.set(d.model, (counts.get(d.model) ?? 0) + 1);
      }
      return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    } catch {
      return null;
    }
  }

  async function overview(): Promise<Overview> {
    const [snapshots, catalog, ignored, autoSync, hosts, providers, config] = await Promise.all([
      readSnapshots(),
      readCatalog(),
      readIgnored(),
      readAutoSync(),
      bb.sdk.hosts.list(),
      bb.sdk.providers.list().catch(() => []),
      readConfig(),
    ]);
    const providerIds = new Set(providers.map((provider) => provider.id));
    const byHost = new Map(snapshots.map((snapshot) => [snapshot.hostId, snapshot]));

    const views: HostView[] = hosts.map((machine) => {
      const snapshot = byHost.get(machine.id);
      const scan = snapshot?.scan ?? null;
      const agentDefs = new Map(AGENTS.map((agent) => [agent.kind, agent]));
      return {
        hostId: machine.id,
        name: machine.name,
        status: machine.status,
        hostname: scan?.hostname ?? "",
        platform: scan?.platform ?? "",
        scannedAt: scan?.scannedAt ?? null,
        error: snapshot?.error ?? null,
        agents: (scan?.agents ?? []).map((agent) => {
          const candidates = agentDefs.get(agent.kind)?.bbProviders ?? [];
          const providerId = candidates.find((id) => providerIds.has(id)) ?? null;
          return {
            ...agent,
            bridged: providerId !== null,
            providerId,
            manageable: isManageable(agent),
          };
        }),
        otherClis: scan?.otherClis ?? [],
      };
    });

    const drift = computeDrift(snapshots, catalog);
    const pending = computePending(snapshots, catalog, ignored);
    const skillsSnapshots = await readSkillsSnapshots();
    const skillsViews = skillsSnapshots.map((snapshot) => ({
      hostId: snapshot.hostId,
      hostName: snapshot.hostName,
      canonicalPath: snapshot.scan.canonicalPath,
      canonHasGit: snapshot.scan.canonHasGit === true,
      rows: computeSkillRows(snapshot.scan.canonicalPath, snapshot.scan.locations)
        .filter((row) => row.state !== "linked")
        // Старые снапшоты в kv не содержат mtime — undefined схемой отвергается.
        .map((row) => ({ ...row, mtime: row.mtime ?? null, canonicalMtime: row.canonicalMtime ?? null })),
    }));
    // Сводка канона по машинам: одна строка на имя. Если хеши разные —
    // свежий mtime это «новее», остальные «устарел».
    const canonNames = new Set<string>();
    const canonByHost = new Map<string, Map<string, { hash: string | null; mtime: number | null; homes: string[]; bytes: number }>>();
    const pluginNames = new Set<string>();
    for (const snapshot of skillsSnapshots) {
      const canon = snapshot.scan.locations.find((item) => item.id === "agents");
      const bbHome = snapshot.scan.locations.find((item) => item.id === "bb");
      const mine = new Map<string, { hash: string | null; mtime: number | null; homes: string[]; bytes: number }>();
      for (const entry of canon?.entries ?? []) {
        if (!entry.hasSkillMd) continue;
        const homes = snapshot.scan.locations
          .filter(
            (location) =>
              location.id !== "agents" &&
              location.entries.some((item) => item.name === entry.name && item.hasSkillMd),
          )
          .map((location) => location.id);
        const stamp = effectiveCanonStamp(entry.name, entry.hash, entry.mtime, snapshot.scan.locations);
        const bbEntry = bbHome?.entries.find((item) => item.name === entry.name && item.hasSkillMd);
        // Копия в доме BB меряется так, как её перенесёт BB, — вместе с мусором.
        const bbDirBytes = bbEntry?.kind === "dir" ? (bbEntry.bbBytes || bbEntry.bytes || 0) : null;
        mine.set(entry.name, {
          hash: stamp.hash,
          mtime: stamp.mtime,
          homes,
          bytes: bbInjectBytes(entry.bytes ?? 0, bbDirBytes),
        });
        canonNames.add(entry.name);
      }
      canonByHost.set(snapshot.hostId, mine);
      for (const name of snapshot.scan.pluginNames ?? []) pluginNames.add(name);
    }
    const skillCanon = [...canonNames].sort((a, b) => a.localeCompare(b)).map((name) => {
      const stamps = skillsSnapshots.map((snapshot) => {
        const entry = canonByHost.get(snapshot.hostId)?.get(name);
        return { hash: entry?.hash ?? null, mtime: entry?.mtime ?? null };
      });
      const states = classifyCanonHostStates(stamps);
      const hosts = skillsSnapshots.map((snapshot, index) => {
        const entry = canonByHost.get(snapshot.hostId)?.get(name);
        return {
          hostId: snapshot.hostId,
          state: states[index]!,
          homes: entry?.homes ?? [],
          mtime: entry?.mtime ?? null,
          bytes: entry?.bytes ?? 0,
        };
      });
      return {
        name,
        fromPlugin: pluginNames.has(name),
        tooHeavy: hosts.some((item) => bbInjectTooHeavy(item.bytes)),
        hosts,
      };
    });

    const skillsPending = skillsViews.flatMap((view) =>
      view.rows
        .filter(
          (row) =>
            row.state === "only-here" ||
            row.state === "diverged" ||
            row.state === "linked-external",
        )
        .map((row) => ({ hostId: view.hostId, hostName: view.hostName, locationId: row.locationId, name: row.name })),
    );

    // --------------------------------------------------------- cli plugins
    const pluginsSnapshots = await readPluginsSnapshots();
    const pluginsSnapByHost = new Map(pluginsSnapshots.map((s) => [s.hostId, s]));

    const pluginDefs = new Map<
      string,
      { id: string; name: string; agent: string; marketplace: string | null; version: string | null; scope: string | null }
    >();

    for (const snap of pluginsSnapshots) {
      if (!snap.scan) continue;
      for (const p of snap.scan.plugins) {
        const key = `${p.agent}:${p.id}`;
        if (!pluginDefs.has(key)) {
          pluginDefs.set(key, p);
        }
      }
    }

    const pluginViews: CliPluginItem[] = [];
    for (const [, def] of pluginDefs) {
      const hostPresence: CliPluginItem["hosts"] = {};
      for (const machine of hosts) {
        const snap = pluginsSnapByHost.get(machine.id);
        const match = snap?.scan?.plugins.find((p) => p.agent === def.agent && p.id === def.id);
        hostPresence[machine.id] = {
          hostName: machine.name,
          installed: Boolean(match),
          enabled: match?.enabled ?? false,
          version: match?.version ?? def.version ?? null,
          installPath: match?.installPath ?? null,
        };
      }

      const agentLabel =
        def.agent === "claude-code"
          ? "Claude Code"
          : def.agent === "opencode"
            ? "OpenCode"
            : def.agent === "codex"
              ? "Codex"
              : def.agent;

      pluginViews.push({
        id: def.id,
        name: def.name,
        agent: def.agent,
        agentLabel,
        marketplace: def.marketplace,
        version: def.version,
        scope: def.scope,
        hosts: hostPresence,
      });
    }

    const AGENT_ORDER: Record<string, number> = { "claude-code": 1, opencode: 2, codex: 3 };
    pluginViews.sort((a, b) => {
      const orderA = AGENT_ORDER[a.agent] ?? 99;
      const orderB = AGENT_ORDER[b.agent] ?? 99;
      if (orderA !== orderB) return orderA - orderB;
      return a.name.localeCompare(b.name);
    });

    // ------------------------------------------------------------ opencode
    const openCodeSnapshots = await readOpenCodeSnapshots();
    const openCodeSnapByHost = new Map(openCodeSnapshots.map((s) => [s.hostId, s]));
    const openCodeHosts = hosts.map((machine) => {
      const snap = openCodeSnapByHost.get(machine.id);
      const scan = snap?.scan ?? null;
      return {
        hostId: machine.id,
        hostName: machine.name,
        installed: scan?.installed ?? false,
        binPath: scan?.binPath ?? null,
        configPath: scan?.configPath ?? null,
        configExists: scan?.configExists ?? false,
        writable: scan?.writable ?? false,
        model: scan?.model ?? null,
        smallModel: scan?.smallModel ?? null,
        enabledProviders: scan?.enabledProviders ?? [],
        plugins: scan?.plugins ?? [],
        warning: scan?.warning ?? null,
        scan,
      };
    });

    const canonicalHostId =
      hosts.find((h) => h.name.includes("Mini"))?.id ??
      hosts[0]?.id ??
      null;

    const providerRows = buildProviderRows(
      openCodeHosts.map((h) => ({ hostId: h.hostId, hostName: h.hostName, scan: h.scan })),
    );

    const openCodeDrift = detectOpenCodeDrift(
      openCodeHosts.map((h) => ({ hostId: h.hostId, hostName: h.hostName, scan: h.scan })),
      canonicalHostId,
    );

    const bbPreselected = await getBbPreselectedModel();
    const canonModel = openCodeHosts.find((h) => h.model)?.model ?? null;
    const canonSmall = openCodeHosts.find((h) => h.smallModel)?.smallModel ?? null;

    const availableModels: OpenCodeModelItem[] = [];
    const modelsResult = await bb.sdk.providers.models({ providerId: "acp-opencode" }).catch(() => null);

    if (modelsResult && Array.isArray((modelsResult as { models?: Array<{ id: string; model?: string; displayName?: string }> }).models)) {
      const list = (modelsResult as { models: Array<{ id: string; model?: string; displayName?: string }> }).models;
      for (const m of list) {
        const fullId = m.model ?? m.id;
        const [pId, ...rest] = fullId.split("/");
        const pName =
          pId === "router9"
            ? "Antigravity (9router)"
            : pId === "zai-coding-plan"
              ? "Z.AI Coding Plan"
              : pId === "deepseek"
                ? "DeepSeek"
                : pId === "opencode"
                  ? "OpenCode Zen"
                  : pId;

        availableModels.push({
          id: fullId,
          name: m.displayName ?? rest.join("/"),
          providerId: pId,
          providerName: pName,
          isDefaultInOpenCode: fullId === canonModel,
          isSmallInOpenCode: fullId === canonSmall,
          isBbPreselected: fullId === bbPreselected,
        });
      }
    } else {
      for (const p of providerRows) {
        for (const h of Object.values(p.hosts)) {
          for (const m of h.models) {
            const fullId = m.includes("/") ? m : `${p.id}/${m}`;
            if (!availableModels.some((item) => item.id === fullId)) {
              availableModels.push({
                id: fullId,
                name: m.replace(/^ag\//, ""),
                providerId: p.id,
                providerName: p.name,
                isDefaultInOpenCode: fullId === canonModel,
                isSmallInOpenCode: fullId === canonSmall,
                isBbPreselected: fullId === bbPreselected,
              });
            }
          }
        }
      }
    }

    const openCodeOverview: OpenCodeOverview = {
      hosts: openCodeHosts.map(({ scan: _, ...h }) => h),
      providers: providerRows,
      availableModels,
      bbPreselectedModel: bbPreselected,
      drift: openCodeDrift,
      canonicalSourceHostId: canonicalHostId,
    };

    return {
      hosts: views,
      catalog,
      pending,
      ignored,
      drift,
      metamcp: metamcpCache,
      probes: await readProbes(),
      autoSync,
      skillsFanOutAuto: LEGACY_SKILLS.fanOutAuto,
      lang: currentLang,
      uiLang: await readUiLangChoice(),
      lastScanAt: (await bb.storage.kv.get<number>("lastScanAt")) ?? null,
      lastSyncAt: (await bb.storage.kv.get<number>("lastSyncAt")) ?? null,
      skills: skillsViews,
      skillCanon,
      skillsPending,
      plugins: pluginViews,
      opencode: openCodeOverview,
      badge:
        pending.length +
        new Set(drift.map((item) => `${item.hostId}:${item.name}`)).size +
        skillsPending.length +
        openCodeDrift.length,
    };
  }

  async function publish(): Promise<Overview> {
    const current = await overview();
    bb.realtime.publish(CHANGED, { badge: current.badge });
    return current;
  }

  // ----------------------------------------------------------------- plan
  interface PlannedOp {
    hostId: string;
    hostName: string;
    kind: string;
    action: "upsert" | "remove";
    name: string;
    reason: "missing" | "different" | "manual";
    server: McpServer;
  }

  async function planOps(hostId: string | null, includeDifferent: boolean): Promise<PlannedOp[]> {
    const [snapshots, catalog] = await Promise.all([readSnapshots(), readCatalog()]);
    const ops: PlannedOp[] = [];
    for (const snapshot of snapshots) {
      if (snapshot.scan === null) continue;
      if (hostId !== null && snapshot.hostId !== hostId) continue;
      for (const agent of managedAgents(snapshot.scan)) {
        for (const entry of catalog) {
          if (!wantsHere(entry, agent.kind)) continue;
          const present = agent.servers.find((server) => server.name === entry.name);
          if (present === undefined) {
            ops.push({
              hostId: snapshot.hostId,
              hostName: snapshot.hostName,
              kind: agent.kind,
              action: "upsert",
              name: entry.name,
              reason: "missing",
              server: entry.spec,
            });
          } else if (includeDifferent && !sameServer(present, entry.spec)) {
            ops.push({
              hostId: snapshot.hostId,
              hostName: snapshot.hostName,
              kind: agent.kind,
              action: "upsert",
              name: entry.name,
              reason: "different",
              server: entry.spec,
            });
          }
        }
      }
    }
    return ops;
  }

  /**
   * Раскатка канона по домам CLI на выбранных машинах. Имена, которые уже
   * отдают плагины-маркетплейсы, машина считает сама и в дома не дублирует.
   */
  async function runSkillsFanOut(
    hostId: string | null,
    dryRun: boolean,
    includePluginNames?: boolean,
    skipHostIds: readonly string[] = [],
  ) {
    const hostsList = await bb.sdk.hosts.list();
    const { targets: connected, disconnected } = partitionSkillHosts(hostsList, hostId);
    const allowed = new Set(selectFanOutHostIds(connected.map((item) => item.id), skipHostIds));
    const targets = connected.filter((item) => allowed.has(item.id));
    const skipped = connected.filter((item) => !allowed.has(item.id));
    const ops: {
      hostId: string;
      hostName: string;
      kind: "link" | "mirror" | "drop" | "pull" | "retire";
      locationId: string;
      name: string;
      reason: string;
      ok: boolean;
      error: string | null;
    }[] = [];
    const skippedPlugin = new Set<string>();
    const errors: string[] = [];
    let applied = 0;
    let failed = 0;
    const failedCallIds: string[] = [...skipHostIds];
    for (const machine of disconnected) {
      if (skipHostIds.includes(machine.id)) continue;
      failed += 1;
      errors.push(disconnectedHostError(machine.name));
    }
    for (const machine of skipped) {
      errors.push(
        `${machine.name}: ${t("раскатка пропущена — синк канона не прошёл")}`,
      );
    }
    for (const machine of targets) {
      try {
        // Пустой список = машина считает плагинные имена сама. Спецзначение
        // "*" означает «исключений нет»: раскатываем канон целиком.
        const pluginNames = (includePluginNames ?? LEGACY_SKILLS.pluginNames) ? ["*"] : [];
        const result = await callHostTimed(
          (timeoutMs) =>
            host.call(
              "skills_fanout",
              { pluginNames, dryRun },
              { hostId: machine.id, timeoutMs },
            ),
          SKILLS_HOST_CALL_TIMEOUT_MS,
        );
        if (result && typeof result === "object" && "ok" in result && result.ok === false) {
          failed += 1;
          failedCallIds.push(machine.id);
          errors.push(
            `${machine.name}: ${"error" in result && typeof result.error === "string" && result.error ? result.error : t("ошибка")}`,
          );
          continue;
        }
        for (const op of result.ops) {
          ops.push({ hostId: machine.id, hostName: machine.name, ...op });
          if (op.ok) applied += 1;
          else {
            failed += 1;
            errors.push(`${machine.name} · ${op.name}: ${op.error ?? t("ошибка")}`);
          }
        }
        for (const name of result.skippedByPlugin) skippedPlugin.add(name);
      } catch (cause) {
        failed += 1;
        failedCallIds.push(machine.id);
        errors.push(`${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    if (!dryRun) await scanAll(hostId, failedCallIds);
    return {
      applied,
      failed,
      ops: ops.slice(0, 500),
      skippedByPlugin: [...skippedPlugin].sort().slice(0, 500),
      errors: errors.slice(0, 100),
    };
  }

  /**
   * Newest/new home trees into ~/.agents/skills on the winning machine,
   * then lay out CLI homes.
   */
  async function runPromoteToCanon(hostId: string | null, dryRun: boolean) {
    const snapshots = await readSkillsSnapshots();
    const scoped = snapshots.filter((item) => hostId === null || item.hostId === hostId);
    const ops = planPromoteToCanon(
      scoped.map((item) => ({
        hostId: item.hostId,
        locations: item.scan.locations,
        pluginNames: item.scan.pluginNames,
      })),
    );
    const errors: string[] = [];
    if (ops.length === 0) return { promoted: 0, promoteFailed: 0, errors };
    if (dryRun) return { promoted: ops.length, promoteFailed: 0, errors };
    const byHost = new Map<string, typeof ops>();
    for (const op of ops) {
      const list = byHost.get(op.hostId) ?? [];
      list.push(op);
      byHost.set(op.hostId, list);
    }
    const names = new Map(scoped.map((item) => [item.hostId, item.hostName]));
    let promoted = 0;
    let promoteFailed = 0;
    for (const [id, hostOps] of byHost) {
      try {
        const result = await callHostTimed(
          (timeoutMs) =>
            host.call(
              "skills_adopt_bulk",
              { ops: hostOps.map(({ locationId, name, mode }) => ({ locationId, name, mode })) },
              { hostId: id, timeoutMs },
            ),
          SKILLS_HOST_CALL_TIMEOUT_MS,
        );
        for (const item of result.results) {
          if (item.ok) promoted += 1;
          else {
            promoteFailed += 1;
            errors.push(`${names.get(id) ?? id} · ${item.name}: ${item.error ?? t("ошибка")}`);
          }
        }
      } catch (cause) {
        promoteFailed += hostOps.length;
        errors.push(`${names.get(id) ?? id}: ${hostCallFailureReason(cause)}`);
      }
    }
    return { promoted, promoteFailed, errors };
  }

  const SKILLS_ARCHIVE_TIMEOUT_MS = 120_000;

  async function runServerBbSkills(dryRun: boolean, includePluginNames?: boolean) {
    const serverLabel = t("сервер BB");
    const empty = {
      applied: 0,
      failed: 0,
      ops: [] as {
        hostId: string;
        hostName: string;
        kind: "link" | "mirror" | "drop" | "pull" | "retire";
        locationId: string;
        name: string;
        reason: string;
        ok: boolean;
        error: string | null;
      }[],
      skippedByPlugin: [] as string[],
      errors: [] as string[],
    };
    const hostsList = await bb.sdk.hosts.list();
    const destRoot = bbServerSkillsDir(bb.server.experimental_dataDir);
    const canonRoot = canonSkillsDir();
    const skipPlugins = !(includePluginNames ?? LEGACY_SKILLS.pluginNames);
    const snapshots = await readSkillsSnapshots();
    const pluginNames = skipPlugins
      ? [...new Set(snapshots.flatMap((item) => item.scan?.pluginNames ?? []))].sort()
      : [];
    const skippedByPlugin = pluginNames.slice(0, 500);
    const errors: string[] = [];

    const canonScan = await scanSkillHome("agents", canonRoot);
    const destScan = await scanSkillHome("bb", destRoot);
    const localCanon = canonScan.entries.filter((item) => item.hasSkillMd);
    const destEntries = destScan.entries.filter((item) => item.hasSkillMd);

    const connectedIds = new Set(hostsList.filter((item) => item.status === "connected").map((item) => item.id));
    let source: (typeof snapshots)[number] | null = null;
    let sourceCount = -1;
    for (const snap of snapshots) {
      if (!connectedIds.has(snap.hostId) || snap.scan === undefined) continue;
      const agents = snap.scan.locations.find((item) => item.id === "agents");
      const count = agents?.entries.filter((item) => item.hasSkillMd).length ?? 0;
      if (count > sourceCount) {
        source = snap;
        sourceCount = count;
      }
    }
    const hostCanon =
      source?.scan?.locations.find((item) => item.id === "agents")?.entries.filter((item) => item.hasSkillMd) ?? [];
    const localNames = new Set(localCanon.map((item) => item.name));
    const combinedCanon = [
      ...localCanon,
      ...hostCanon.filter((item) => !localNames.has(item.name)),
    ];

    if (combinedCanon.length === 0) {
      errors.push(`${serverLabel}: ${t("на сервере BB нет канона и не задан git-remote синка")}`);
      return { ...empty, failed: 1, skippedByPlugin, errors: errors.slice(0, 100) };
    }

    const planned = planServerBbMirror({
      canon: combinedCanon.map((item) => ({
        name: item.name,
        kind: item.kind,
        hash: item.hash,
        mtime: item.mtime,
        bytes: item.bytes ?? 0,
      })),
      dest: destEntries.map((item) => ({
        name: item.name,
        kind: item.kind,
        hash: item.hash,
        mtime: item.mtime,
        junk: item.junk ?? false,
      })),
      pluginNames,
    });

    let applied = 0;
    let failed = 0;
    const ops: typeof empty.ops = [];
    for (const op of planned) {
      if (op.blocked === true) {
        failed += 1;
        errors.push(`${serverLabel} · ${op.name}: ${op.reason}`);
        ops.push({
          hostId: "bb-server",
          hostName: serverLabel,
          kind: "mirror",
          locationId: "bb",
          name: op.name,
          reason: op.reason,
          ok: false,
          error: op.reason,
        });
        continue;
      }
      if (!isSafeSkillName(op.name)) {
        failed += 1;
        ops.push({
          hostId: "bb-server",
          hostName: serverLabel,
          kind: "mirror",
          locationId: "bb",
          name: op.name,
          reason: op.reason,
          ok: false,
          error: t("ошибка"),
        });
        continue;
      }
      try {
        if (localNames.has(op.name)) {
          await mirrorSkillFromCanon(canonRoot, destRoot, op.name, dryRun);
        } else if (source === null) {
          throw new Error(t("на сервере BB нет канона и не задан git-remote синка"));
        } else {
          const packed = await callHostTimed(
            (timeoutMs) =>
              host.call("skills_archive", { name: op.name }, { hostId: source.hostId, timeoutMs }),
            SKILLS_ARCHIVE_TIMEOUT_MS,
          );
          if (packed.ok !== true || packed.archiveBase64 === null) {
            throw new Error(packed.error ?? t("ошибка"));
          }
          await extractSkillArchive(destRoot, op.name, packed.archiveBase64, dryRun);
        }
        applied += 1;
        ops.push({
          hostId: "bb-server",
          hostName: serverLabel,
          kind: "mirror",
          locationId: "bb",
          name: op.name,
          reason: op.reason,
          ok: true,
          error: null,
        });
      } catch (cause) {
        failed += 1;
        const error = cause instanceof Error ? cause.message : String(cause);
        errors.push(`${serverLabel} · ${op.name}: ${error}`);
        ops.push({
          hostId: "bb-server",
          hostName: serverLabel,
          kind: "mirror",
          locationId: "bb",
          name: op.name,
          reason: op.reason,
          ok: false,
          error,
        });
      }
    }
    return { applied, failed, ops, skippedByPlugin, errors: errors.slice(0, 100) };
  }

  /**
   * One button / CLI / hourly tick: promote winners into canon, then fan-out.
   * dry-run does not write.
   */
  async function runSkillsRollout(hostId: string | null, dryRun: boolean, includePluginNames?: boolean) {
    await scanAll(hostId);
    const promote = await runPromoteToCanon(hostId, dryRun);
    const errors: string[] = [...promote.errors];
    const fan = await runSkillsFanOut(hostId, dryRun, includePluginNames);
    errors.push(...fan.errors);
    const server = await runServerBbSkills(dryRun, includePluginNames);
    errors.push(...server.errors);
    const skipped = [...new Set([...fan.skippedByPlugin, ...server.skippedByPlugin])].sort().slice(0, 500);
    return {
      promoted: promote.promoted,
      promoteFailed: promote.promoteFailed,
      applied: fan.applied + server.applied,
      failed: fan.failed + server.failed,
      ops: [...fan.ops, ...server.ops].slice(0, 500),
      skippedByPlugin: skipped,
      errors: errors.slice(0, 100),
    };
  }

  /** Архив снимков по машинам, новые сверху. */
  async function runSkillsBackups(hostId: string | null) {
    const hostsList = await bb.sdk.hosts.list();
    const targets = hostsList.filter(
      (candidate) => (hostId === null || candidate.id === hostId) && candidate.status === "connected",
    );
    const collected: {
      hostId: string;
      hostName: string;
      id: string;
      name: string;
      at: string;
      reason: string;
      locationId: string;
      hash: string | null;
      files: number;
      bytes: number;
      unique: boolean;
    }[] = [];
    const errors: string[] = [];
    for (const machine of targets) {
      try {
        const result = await host.call("skills_backups_list", {}, { hostId: machine.id });
        for (const item of result.backups) {
          collected.push({ hostId: machine.id, hostName: machine.name, ...item });
        }
      } catch (cause) {
        errors.push(`${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    collected.sort((a, b) => b.at.localeCompare(a.at) || a.name.localeCompare(b.name));
    return { backups: collected.slice(0, 1000), errors: errors.slice(0, 100) };
  }

  async function runSync(
    hostId: string | null,
    dryRun: boolean,
    includeDifferent: boolean,
  ): Promise<{ applied: number; failed: number; errors: string[] }> {
    const ops = await planOps(hostId, includeDifferent);
    const grouped = new Map<string, PlannedOp[]>();
    for (const op of ops) {
      const list = grouped.get(op.hostId) ?? [];
      list.push(op);
      grouped.set(op.hostId, list);
    }
    let applied = 0;
    let failed = 0;
    const errors: string[] = [];
    for (const [targetHost, hostOps] of grouped) {
      const payload: ApplyOp[] = hostOps.map((op) => ({
        kind: op.kind,
        action: op.action,
        server: op.server,
      }));
      try {
        const result = await host.call(
          "apply",
          { ops: payload, dryRun },
          { hostId: targetHost },
        );
        for (const item of result.results) {
          if (item.ok) applied += 1;
          else {
            failed += 1;
            errors.push(`${hostOps[0]?.hostName ?? targetHost} / ${item.kind} / ${item.name}: ${item.error ?? t("ошибка")}`);
          }
        }
      } catch (cause) {
        failed += payload.length;
        errors.push(
          `${hostOps[0]?.hostName ?? targetHost}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
    if (!dryRun && applied > 0) {
      await bb.storage.kv.set("lastSyncAt", Date.now());
      await scanAll(hostId);
    }
    return { applied, failed, errors: errors.slice(0, 100) };
  }

  /** Manual-only: take one server off every managed agent it is present on. */
  async function runPurge(
    name: string,
    hostId: string | null,
    includeGateways: boolean,
    dryRun: boolean,
  ): Promise<{ removed: number; failed: number; errors: string[] }> {
    const snapshots = await readSnapshots();
    let removed = 0;
    let failed = 0;
    const errors: string[] = [];
    for (const snapshot of snapshots) {
      if (snapshot.scan === null) continue;
      if (hostId !== null && snapshot.hostId !== hostId) continue;
      const ops: ApplyOp[] = [];
      const targets = includeGateways
        ? snapshot.scan.agents.filter(
            (agent) => isManageable(agent) || (agent.gateway && agent.configExists && agent.writable),
          )
        : managedAgents(snapshot.scan);
      for (const agent of targets) {
        const found = agent.servers.find((server) => server.name === name);
        if (found !== undefined) ops.push({ kind: agent.kind, action: "remove", server: found });
      }
      if (ops.length === 0) continue;
      try {
        const result = await host.call("apply", { ops, dryRun }, { hostId: snapshot.hostId });
        for (const item of result.results) {
          if (item.ok) removed += 1;
          else {
            failed += 1;
            errors.push(`${snapshot.hostName} / ${item.kind} / ${item.name}: ${item.error ?? t("ошибка")}`);
          }
        }
      } catch (cause) {
        failed += ops.length;
        errors.push(`${snapshot.hostName}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    if (removed > 0 && !dryRun) await scanAll(hostId);
    return { removed, failed, errors: errors.slice(0, 100) };
  }

  /**
   * Включает или выключает сервер там, где формат конфига это понимает
   * (Codex, OpenCode, Grok). Остальные конфиги считаются пропущенными: у
   * Claude Code, например, флага выключения нет — там сервер только удаляют.
   */
  async function runSetEnabled(
    name: string,
    hostId: string | null,
    enabled: boolean,
  ): Promise<{ changed: number; skipped: number; errors: string[] }> {
    const snapshots = await readSnapshots();
    let changed = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (const snapshot of snapshots) {
      if (snapshot.scan === null) continue;
      if (hostId !== null && snapshot.hostId !== hostId) continue;
      const ops: ApplyOp[] = [];
      for (const agent of snapshot.scan.agents) {
        if (!agent.installed) continue;
        const found = agent.servers.find((server) => server.name === name);
        if (found === undefined) continue;
        if (!agent.writable || !supportsDisable(agent.kind)) {
          skipped += 1;
          continue;
        }
        if ((found.disabled === true) === !enabled) continue;
        ops.push({
          kind: agent.kind,
          action: "upsert",
          server: { ...found, disabled: enabled ? undefined : true },
        });
      }
      if (ops.length === 0) continue;
      try {
        const result = await host.call("apply", { ops, dryRun: false }, { hostId: snapshot.hostId });
        for (const item of result.results) {
          if (item.ok) changed += 1;
          else {
            errors.push(`${snapshot.hostName} / ${item.kind} / ${item.name}: ${item.error ?? t("ошибка")}`);
          }
        }
      } catch (cause) {
        errors.push(`${snapshot.hostName}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    if (changed > 0) await scanAll(hostId);
    return { changed, skipped, errors: errors.slice(0, 100) };
  }

  /**
   * Разбирает вставленный пользователем JSON с серверами для шлюза. Понимает
   * и обёртку {"mcpServers": {...}}, и голую карту имя → запись.
   */
  function parseGatewayServers(
    text: string,
  ): { servers: McpServer[]; errors: string[] } {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (cause) {
      throw new Error(
        tp("JSON не разобран: {0}", cause instanceof Error ? cause.message : String(cause)),
      );
    }
    if (document === null || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(t("Ожидается JSON-объект с картой серверов"));
    }
    const doc = document as Record<string, unknown>;
    const inner = doc.mcpServers;
    const bucket =
      inner !== null && typeof inner === "object" && !Array.isArray(inner)
        ? (inner as Record<string, unknown>)
        : doc;
    if (Object.keys(bucket).length === 0) {
      throw new Error(t("В тексте нет ни одного сервера"));
    }
    const servers: McpServer[] = [];
    const errors: string[] = [];
    for (const [name, raw] of Object.entries(bucket)) {
      const server = fromDialect("metamcp", name, raw);
      if (server === null) {
        errors.push(tp("{0}: в записи нет ни command, ни url", name));
        continue;
      }
      servers.push(server);
    }
    return { servers, errors };
  }

  /**
   * Добавляет серверы за шлюз MetaMCP на одной машине: дописывает детей в
   * ~/.agents/metamcp.mcp.json (бэкап + атомарная запись на стороне хоста —
   * это обычный apply к агенту metamcp-stdio). Конфиг шлюза только
   * редактируется: несуществующий файл плагин не создаёт.
   */
  async function runGatewayAdd(
    hostId: string,
    text: string,
  ): Promise<{ added: number; replaced: string[]; backups: string[]; errors: string[] }> {
    const snapshots = await readSnapshots();
    const snapshot = snapshots.find((item) => item.hostId === hostId);
    if (snapshot === undefined || snapshot.scan === null) {
      throw new Error(t("Машина не на связи или ещё не сканировалась"));
    }
    const gateway = snapshot.scan.agents.find((agent) => agent.kind === "metamcp-stdio");
    if (gateway === undefined || !gateway.configExists) {
      throw new Error(
        tp("На «{0}» нет конфига шлюза ~/.agents/metamcp.mcp.json — плагин не создаёт конфиги с неподтверждённым путём", snapshot.hostName),
      );
    }
    if (!gateway.writable) {
      throw new Error(gateway.warning ?? t("Конфиг шлюза недоступен для записи"));
    }
    const { servers, errors } = parseGatewayServers(text);
    if (servers.length === 0) {
      throw new Error(errors.join("\n") || t("Не найдено ни одного сервера"));
    }
    const replaced = servers
      .filter((server) => gateway.servers.some((item) => item.name === server.name))
      .map((server) => server.name);
    const ops: ApplyOp[] = servers.map((server) => ({
      kind: "metamcp-stdio",
      action: "upsert",
      server,
    }));
    const result = await host.call("apply", { ops, dryRun: false }, { hostId });
    const failed = result.results.filter((item) => !item.ok);
    if (failed.length === 0) await scanAll(hostId);
    return {
      added: result.results.length - failed.length,
      replaced,
      backups: result.backups,
      errors: [
        ...errors,
        ...failed.map((item) => `${item.name}: ${item.error ?? t("ошибка")}`),
      ].slice(0, 100),
    };
  }

  const PROBE_TIMEOUT_MS = 15_000;

  /**
   * Живая проверка: на каждой машине выполняется настоящий MCP-handshake.
   * Запускается только по команде пользователя — для stdio это запуск процесса.
   */
  async function runProbe(
    hostId: string | null,
    name: string | null,
  ): Promise<{ checked: number; failed: number }> {
    const snapshots = await readSnapshots();
    const previous = await readProbes();
    const fresh: ProbeView[] = [];
    let checked = 0;
    let failed = 0;
    for (const snapshot of snapshots) {
      if (snapshot.scan === null) continue;
      if (hostId !== null && snapshot.hostId !== hostId) continue;
      const targets: { kind: string; name: string }[] = [];
      for (const agent of snapshot.scan.agents) {
        if (!agent.installed) continue;
        for (const server of agent.servers) {
          if (name !== null && server.name !== name) continue;
          targets.push({ kind: agent.kind, name: server.name });
        }
      }
      if (targets.length === 0) continue;
      try {
        const result = await host.call(
          "probe",
          { targets: targets.slice(0, 60), timeoutMs: PROBE_TIMEOUT_MS },
          { hostId: snapshot.hostId },
        );
        for (const item of result.results) {
          fresh.push({ ...item, hostId: snapshot.hostId });
          checked += 1;
          if (!item.ok) failed += 1;
        }
      } catch (cause) {
        bb.log.info(
          `probe failed on ${snapshot.hostName}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
    // Старые результаты по непроверенным серверам сохраняем, свежие — заменяют.
    const replaced = new Set(fresh.map((item) => `${item.hostId}:${item.kind}:${item.name}`));
    const merged = [
      ...previous.filter((item) => !replaced.has(`${item.hostId}:${item.kind}:${item.name}`)),
      ...fresh,
    ];
    await bb.storage.kv.set("probes", merged.slice(-400));
    return { checked, failed };
  }

  // -------------------------------------------------------------- catalog
  async function adopt(names: readonly string[], scope: "global" | "local-only" | null) {
    const [catalog, snapshots] = await Promise.all([readCatalog(), readSnapshots()]);
    const pending = computePending(snapshots, catalog, await readIgnored());
    const byName = new Map(pending.map((entry) => [entry.name, entry]));
    const next = [...catalog];
    for (const name of names) {
      const candidate = byName.get(name);
      if (candidate === undefined) continue;
      next.push({
        name: candidate.name,
        spec: candidate.spec,
        scope: scope ?? (candidate.localOnly ? "local-only" : "global"),
        targets: [],
        origin: { hostId: candidate.hostId, kind: candidate.kind },
        updatedAt: Date.now(),
      });
    }
    await writeCatalog(next);
  }

  // ------------------------------------------------------------- opencode
  async function runOpenCodeSync(args: {
    sourceHostId: string | null;
    targetHostId: string | null;
    syncProviders: boolean;
    syncModels: boolean;
    syncEnabled: boolean;
    dryRun: boolean;
  }): Promise<{ synced: number; errors: string[] }> {
    const openCodeSnapshots = await readOpenCodeSnapshots();
    const hostsList = await bb.sdk.hosts.list();

    const srcId =
      args.sourceHostId ??
      hostsList.find((h) => h.name.includes("Mini"))?.id ??
      hostsList[0]?.id;

    const sourceSnap = openCodeSnapshots.find((s) => s.hostId === srcId);
    if (!sourceSnap || !sourceSnap.scan || !sourceSnap.scan.configExists) {
      throw new Error(t("Конфиг OpenCode на исходной машине не найден"));
    }

    const targets = hostsList.filter(
      (candidate) =>
        (args.targetHostId === null || candidate.id === args.targetHostId) &&
        candidate.id !== srcId &&
        candidate.status === "connected",
    );

    let synced = 0;
    const errors: string[] = [];

    for (const machine of targets) {
      const ops: OpenCodeOp[] = [];

      if (args.syncProviders) {
        for (const [pId, pCfg] of Object.entries(sourceSnap.scan.providers)) {
          if (pCfg.raw) {
            ops.push({
              action: "upsert_provider",
              providerId: pId,
              config: pCfg.raw,
              enable: sourceSnap.scan.enabledProviders.includes(pId),
            });
          }
        }
      }

      if (args.syncModels) {
        ops.push({
          action: "set_models",
          model: sourceSnap.scan.model ?? undefined,
          smallModel: sourceSnap.scan.smallModel ?? undefined,
        });
      }

      if (args.syncEnabled) {
        ops.push({
          action: "set_enabled",
          enabledProviders: sourceSnap.scan.enabledProviders,
        });
      }

      if (ops.length === 0) continue;

      try {
        const res = await host.call("opencode_apply", { ops, dryRun: args.dryRun }, { hostId: machine.id });
        if (res.ok) {
          synced += 1;
          if (res.scan) {
            await bb.storage.kv.set(`opencode:${machine.id}`, {
              hostId: machine.id,
              hostName: machine.name,
              scan: res.scan,
              at: Date.now(),
            });
          }
        } else {
          errors.push(`${machine.name}: ${res.error ?? t("ошибка")}`);
        }
      } catch (cause) {
        errors.push(`${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }

    return { synced, errors: errors.slice(0, 100) };
  }

  async function runOpenCodeClean(args: {
    hostId: string | null;
    providerIds?: string[];
    dryRun: boolean;
  }): Promise<{ removed: number; errors: string[] }> {
    const openCodeSnapshots = await readOpenCodeSnapshots();
    const hostsList = await bb.sdk.hosts.list();

    const targets = hostsList.filter(
      (candidate) => (args.hostId === null || candidate.id === args.hostId) && candidate.status === "connected",
    );

    let removed = 0;
    const errors: string[] = [];

    for (const machine of targets) {
      const snap = openCodeSnapshots.find((s) => s.hostId === machine.id);
      if (!snap || !snap.scan || !snap.scan.configExists) continue;

      const toRemove =
        args.providerIds && args.providerIds.length > 0
          ? args.providerIds
          : Object.keys(snap.scan.providers).filter((id) => STALE_OPENCODE_PROVIDERS.has(id));

      if (toRemove.length === 0) continue;

      const ops: OpenCodeOp[] = toRemove.map((pId) => ({
        action: "remove_provider",
        providerId: pId,
      }));

      try {
        const res = await host.call("opencode_apply", { ops, dryRun: args.dryRun }, { hostId: machine.id });
        if (res.ok) {
          removed += toRemove.length;
          if (res.scan) {
            await bb.storage.kv.set(`opencode:${machine.id}`, {
              hostId: machine.id,
              hostName: machine.name,
              scan: res.scan,
              at: Date.now(),
            });
          }
        } else {
          errors.push(`${machine.name}: ${res.error ?? t("ошибка")}`);
        }
      } catch (cause) {
        errors.push(`${machine.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }

    return { removed, errors: errors.slice(0, 100) };
  }

  // ------------------------------------------------------------------ rpc
  bb.rpc.register(rpcContract, {
    ...skillsHub.handlers,
    overview: () => overview(),
    rescan: async ({ hostId }) => {
      await Promise.all([scanAll(hostId), refreshMetaMcp()]);
      return publish();
    },
    adopt: async ({ names, scope }) => {
      await adopt(names, scope);
      return publish();
    },
    ignore: async ({ names }) => {
      const ignored = new Set(await readIgnored());
      for (const name of names) ignored.add(name);
      await bb.storage.kv.set("ignored", [...ignored]);
      return publish();
    },
    unignore: async ({ names }) => {
      const ignored = new Set(await readIgnored());
      for (const name of names) ignored.delete(name);
      await bb.storage.kv.set("ignored", [...ignored]);
      return publish();
    },
    catalog_update: async ({ name, scope, targets, spec }) => {
      const catalog = await readCatalog();
      const entry = catalog.find((candidate) => candidate.name === name);
      if (entry === undefined) throw new Error(tp("Нет записи каталога: {0}", name));
      if (scope !== null) entry.scope = scope;
      if (targets !== null) entry.targets = targets;
      if (spec !== null) entry.spec = spec;
      entry.updatedAt = Date.now();
      await writeCatalog(catalog);
      return publish();
    },
    catalog_remove: async ({ name }) => {
      const catalog = await readCatalog();
      await writeCatalog(catalog.filter((entry) => entry.name !== name));
      return publish();
    },
    purge: async ({ name, hostId, includeGateways, dryRun }) => {
      const result = await runPurge(name, hostId, includeGateways, dryRun);
      if (dryRun) return { ...result, overview: await overview() };
      const catalog = await readCatalog();
      await writeCatalog(catalog.filter((entry) => entry.name !== name));
      const ignored = new Set(await readIgnored());
      ignored.add(name);
      await bb.storage.kv.set("ignored", [...ignored]);
      return { ...result, overview: await publish() };
    },
    plan: async ({ hostId }) => ({
      operations: (await planOps(hostId, true)).map(({ server: _server, ...rest }) => rest),
    }),
    sync: async ({ hostId, dryRun, includeDifferent }) => {
      const result = await runSync(hostId, dryRun, includeDifferent);
      return { ...result, overview: await publish() };
    },
    probe: async ({ hostId, name }) => {
      const result = await runProbe(hostId, name);
      return { ...result, overview: await publish() };
    },
    set_server_enabled: async ({ name, hostId, enabled }) => {
      const result = await runSetEnabled(name, hostId, enabled);
      return { ...result, overview: await publish() };
    },
    gateway_add: async ({ hostId, text }) => {
      const result = await runGatewayAdd(hostId, text);
      return { ...result, overview: await publish() };
    },
    skill_adopt: async ({ hostId, locationId, name, mode }) => {
      // Отказ машины (нельзя удалять без симлинка, скилла нет на месте и т.п.)
      // раньше терялся молча — строка просто не менялась. Теперь это ошибка.
      const result = await host.call("skills_adopt", { locationId, name, mode }, { hostId });
      if (!result.ok) throw new Error(tp("Скилл {0}: {1}", name, t(result.error ?? "не удалось")));
      await scanAll(hostId);
      return publish();
    },
    skill_adopt_bulk: async ({ ops }) => {
      const byHost = new Map<string, typeof ops>();
      for (const op of ops) {
        const list = byHost.get(op.hostId) ?? [];
        list.push(op);
        byHost.set(op.hostId, list);
      }
      let changed = 0;
      let failed = 0;
      const errors: string[] = [];
      for (const [hostId, hostOps] of byHost) {
        try {
          const result = await host.call(
            "skills_adopt_bulk",
            { ops: hostOps.map(({ locationId, name, mode }) => ({ locationId, name, mode })) },
            { hostId },
          );
          for (const item of result.results) {
            if (item.ok) changed += 1;
            else {
              failed += 1;
              errors.push(`${item.name}: ${item.error ?? t("ошибка")}`);
            }
          }
        } catch (cause) {
          failed += hostOps.length;
          errors.push(cause instanceof Error ? cause.message : String(cause));
        }
      }
      await scanAll(null);
      return { changed, failed, errors: errors.slice(0, 100), overview: await publish() };
    },
    set_language: async ({ lang: next }) => {
      currentLang = next;
      setLang(next);
      await bb.storage.kv.set("lang", next);
      return publish();
    },
    ui_language_set: async ({ choice }) => {
      await bb.storage.kv.set("uiLang", choice);
      // Pages pick the new language up on the next overview refresh.
      await publish();
      return { choice };
    },
    skills_fanout: async ({ hostId, dryRun }) => ({
      ...(await runSkillsRollout(hostId, dryRun)),
      overview: await publish(),
    }),
    skills_backups: async ({ hostId }) => runSkillsBackups(hostId),
    skills_backup_restore: async ({ hostId, id }) => {
      const result = await host.call("skills_backup_restore", { id }, { hostId });
      if (!result.ok) throw new Error(result.error ?? t("не удалось восстановить снимок"));
      await scanAll(hostId);
      return { ok: true, message: result.message, overview: await publish() };
    },
    opencode_sync: async ({ sourceHostId, targetHostId, syncProviders, syncModels, syncEnabled, dryRun }) => {
      const result = await runOpenCodeSync({ sourceHostId, targetHostId, syncProviders, syncModels, syncEnabled, dryRun });
      return { ...result, overview: await publish() };
    },
    opencode_clean: async ({ hostId, providerIds, dryRun }) => {
      const result = await runOpenCodeClean({ hostId, providerIds, dryRun });
      return { ...result, overview: await publish() };
    },
    opencode_apply: async ({ hostId, ops, dryRun }) => {
      const hostsList = await bb.sdk.hosts.list();
      const target = hostsList.find((h) => h.id === hostId);
      if (!target) throw new Error(t("Машина не найдена"));

      try {
        const res = await host.call("opencode_apply", { ops, dryRun }, { hostId });
        if (res.ok && res.scan) {
          await bb.storage.kv.set(`opencode:${hostId}`, {
            hostId,
            hostName: target.name,
            scan: res.scan,
            at: Date.now(),
          });
        }
        return { ok: res.ok, error: res.error, overview: await publish() };
      } catch (cause) {
        return {
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
          overview: await publish(),
        };
      }
    },
    opencode_set_default_model: async ({ modelId, smallModelId, setAsOpenCodeDefault }) => {
      let updatedHosts = 0;

      if (setAsOpenCodeDefault) {
        const hostsList = await bb.sdk.hosts.list();
        const targets = hostsList.filter((c) => c.status === "connected");
        for (const machine of targets) {
          try {
            const ops: OpenCodeOp[] = [{ action: "set_models", model: modelId, smallModel: smallModelId }];
            const res = await host.call("opencode_apply", { ops, dryRun: false }, { hostId: machine.id });
            if (res.ok) {
              updatedHosts += 1;
              if (res.scan) {
                await bb.storage.kv.set(`opencode:${machine.id}`, {
                  hostId: machine.id,
                  hostName: machine.name,
                  scan: res.scan,
                  at: Date.now(),
                });
              }
            }
          } catch (cause) {
            bb.log.info(`failed to set opencode default model on ${machine.name}: ${cause}`);
          }
        }
      }

      return {
        ok: true,
        updatedHosts,
        overview: await publish(),
      };
    },
    set_auto_sync: async ({ enabled }) => {
      await bb.storage.kv.set("autoSync", enabled);
      return publish();
    },
    set_skills_fanout_auto: async ({ enabled }) => {
      void enabled; // the machine canon is gone; kept for old clients
      return publish();
    },
    gateway_settings: async () => gatewaySettingsView(),
    gateway_settings_set: async (input) => {
      await settings.experimental_set({
        ...(input.type !== undefined ? { metamcpType: input.type } : {}),
        ...(input.url !== undefined ? { metamcpUrl: input.url.trim() } : {}),
        ...(input.apiKey !== undefined ? { metamcpApiKey: input.apiKey.trim(), metamcpApiKeyEnv: "" } : {}),
        ...(input.apiKeyEnv !== undefined ? { metamcpApiKeyEnv: input.apiKeyEnv.trim(), metamcpApiKey: "" } : {}),
        ...(input.namespaces !== undefined ? { metamcpNamespaces: input.namespaces.trim() } : {}),
      });
      if (input.apiKey !== undefined || input.apiKeyEnv !== undefined) {
        gatewayEnvKeys.clear();
      }
      await refreshMetaMcp();
      await publish();
      return gatewaySettingsView();
    },
  });

  // ------------------------------------------------------------- schedule
  bb.background.schedule("sweep", SWEEP_CRON, async () => {
    await Promise.all([scanAll(null), refreshMetaMcp()]);
    if (await readAutoSync()) {
      const result = await runSync(null, false, false);
      bb.log.info(`auto sync: applied ${result.applied}, failed ${result.failed}`);
    }
    // Skills live on the hub now: count leftovers on the machines and place new skills.
    await skillsHub.refreshMachines().catch((cause: unknown) => bb.log.warn(`skills machines: ${String(cause)}`));
    // Experimental hub-only mode: publish what the hub lacks, then archive the copies.
    if ((await readConfig()).skillsHubOnly) {
      await skillsHub.enforceHubOnly().catch((cause: unknown) => bb.log.warn(`skills hub-only: ${String(cause)}`));
    }
    if ((await readConfig()).skillsClassifierAuto) skillsHub.kick();
    await publish();
  });

  // First start after install: sweep the machines now instead of waiting for the hourly schedule.
  void (async () => {
    if ((await readSnapshots()).length > 0) return;
    await scanAll(null);
    await publish();
  })().catch((cause: unknown) => bb.log.warn(`first scan: ${String(cause)}`));

  // ------------------------------------------------------------------ cli
  const usage = [
    "Usage:",
    t("  bb tools status [--json]        Каталог, машины, расхождения"),
    t("  bb tools scan [--host <id>]     Пересканировать машины"),
    t("  bb tools catalog [--json]       Записи каталога"),
    t("  bb tools pending [--json]       Новые серверы, ещё не принятые"),
    t("  bb tools adopt <name...>        Принять серверы в каталог"),
    t("  bb tools ignore <name...>       Больше не предлагать"),
    t("  bb tools unignore <name...>     Вернуть скрытый сервер"),
    t("  bb tools plan [--host <id>]     Что изменит синхронизация"),
    "  bb tools sync [--host <id>] [--dry-run] [--with-different]",
    t("  bb tools forget <name>          Убрать запись из каталога"),
    t("  bb tools remove <name> [--with-gateways]   Удалить сервер со всех машин"),
    t("  bb tools probe [<name>]         Живая проверка связи"),
    t("  bb tools enable|disable <name>  Включить или выключить сервер"),
    t("  bb tools auto on|off            Автосинхронизация раз в час"),
    t("  bb tools gateway-add <файл> --host <id>  Добавить серверы за шлюз"),
    t("  bb tools lang [ru|en]           Язык интерфейса и вывода"),
    ...SKILLS_CLI_USAGE.map((line) => t(line)),
  ].join("\n");

  function renderStatus(current: Overview): string {
    const lines: string[] = [];
    lines.push(tp("Каталог: {0}, автосинхронизация {1}", plural(current.catalog.length, ["сервер", "сервера", "серверов"]), current.autoSync ? t("включена") : t("выключена")));
    for (const machine of current.hosts) {
      const installed = machine.agents.filter((agent) => agent.installed);
      const missing = current.drift.filter((item) => item.hostId === machine.hostId && item.state === "missing").length;
      const different = current.drift.filter((item) => item.hostId === machine.hostId && item.state === "different").length;
      lines.push(
        `\n${machine.name} [${machine.status}] ${machine.hostname}` +
          (machine.error === null ? "" : `\n  ${tp("ошибка: {0}", machine.error)}`),
      );
      for (const agent of installed) {
        lines.push(
          `  ${agent.label}: ${plural(agent.servers.length, ["сервер", "сервера", "серверов"])}${agent.bridged ? "" : `  (${t("нет провайдера BB")})`}${agent.writable ? "" : `  (${t("только чтение")})`}`,
        );
      }
      if (machine.otherClis.length > 0) {
        lines.push(`  ${tp("другие CLI: {0}", machine.otherClis.map((cli) => cli.bin).join(", "))}`);
      }
      lines.push(`  ${tp("расхождения: не хватает {0}, отличается {1}", missing, different)}`);
    }
    if (current.pending.length > 0) {
      lines.push(`\n${tp("Новые серверы ({0}):", current.pending.length)}`);
      for (const item of current.pending) {
        lines.push(
          `  ${item.name}  ← ${item.hostName}/${item.kind}${item.localOnly ? `  [${tp("локальный: {0}", translateDiagnostic(item.reason))}]` : ""}`,
        );
      }
    }
    for (const namespace of current.metamcp) {
      const heading =
        namespace.provider === "mcphub"
          ? namespace.namespace === "mcphub"
            ? "MCPHub"
            : `MCPHub /${namespace.namespace}`
          : `MetaMCP /${namespace.namespace}`;
      lines.push(
        `\n${heading}: ` +
          (namespace.error === null
            ? namespace.servers
                .map((server) => {
                  if (server.status === "disabled") return `${server.name} (${t("выкл")})`;
                  if (server.status === "disconnected") return `${server.name} (${t("не в сети")})`;
                  return `${server.name}(${server.tools})`;
                })
                .join(", ")
            : tp("ошибка {0}", namespace.error)),
      );
    }
    return lines.join("\n");
  }

  const LEGACY_SKILL_COMMANDS = new Set(["skills-adopt", "skills-fanout", "skills-backups", "skills-restore", "skills-sync"]);
  async function callerHost(threadId: string | undefined): Promise<string | null> {
    if (threadId === undefined) return null;
    const found = (await bb.sdk.threads.get({ threadId }).catch(() => null)) as
      | { environment?: { hostId?: string }; thread?: { environment?: { hostId?: string } } }
      | null;
    return found?.environment?.hostId ?? found?.thread?.environment?.hostId ?? null;
  }

  bb.cli.register({
    name: "tools",
    summary: t("Инструменты агентов: MCP-серверы и навыки на всех машинах BB"),
    commands: [
      { name: "status", summary: t("Каталог, машины и расхождения"), usage: "bb tools status [--json]" },
      { name: "scan", summary: t("Пересканировать машины"), usage: "bb tools scan [--host <id>]" },
      { name: "catalog", summary: t("Записи каталога"), usage: "bb tools catalog [--json]" },
      { name: "pending", summary: t("Новые серверы"), usage: "bb tools pending [--json]" },
      { name: "adopt", summary: t("Принять серверы в каталог"), usage: "bb tools adopt <name...>" },
      { name: "ignore", summary: t("Больше не предлагать сервер"), usage: "bb tools ignore <name...>" },
      {
        name: "unignore",
        summary: t("Вернуть скрытый сервер в предложения"),
        usage: "bb tools unignore <name...>",
      },
      { name: "plan", summary: t("Показать план синхронизации"), usage: "bb tools plan [--host <id>]" },
      {
        name: "sync",
        summary: t("Синхронизировать машины с каталогом"),
        usage: "bb tools sync [--host <id>] [--dry-run] [--with-different]",
      },
      {
        name: "forget",
        summary: t("Убрать запись из каталога, машины не трогать"),
        usage: "bb tools forget <name>",
      },
      {
        name: "remove",
        summary: t("Удалить сервер со всех машин"),
        usage: "bb tools remove <name> [--host <id>] [--with-gateways] [--dry-run]",
      },
      {
        name: "probe",
        summary: t("Живая проверка связи с серверами"),
        usage: "bb tools probe [<name>] [--host <id>]",
      },
      {
        name: "enable",
        summary: t("Включить сервер там, где формат это поддерживает"),
        usage: "bb tools enable <name> [--host <id>]",
      },
      {
        name: "disable",
        summary: t("Выключить сервер, не удаляя его"),
        usage: "bb tools disable <name> [--host <id>]",
      },
      { name: "auto", summary: t("Автосинхронизация раз в час"), usage: "bb tools auto on|off" },
      {
        name: "gateway-add",
        summary: t("Добавить серверы за шлюз MetaMCP из JSON-файла"),
        usage: t("bb tools gateway-add <файл.json> --host <id>"),
      },
      {
        name: "lang",
        summary: t("Язык интерфейса и вывода: ru или en"),
        usage: "bb tools lang [ru|en]",
      },
      { name: "skills-hub", summary: t("Навыки на хабе: git, проблемы, копии на машинах"), usage: "bb tools skills-hub [--json]" },
      { name: "skills-tree", summary: t("Дерево категорий навыков"), usage: "bb tools skills-tree [--skills] [--json]" },
      {
        name: "skills-publish",
        summary: t("Опубликовать навык на хаб"),
        usage: t("bb tools skills-publish <папка> [--host <машина>] [--dry-run]"),
      },
      {
        name: "skills-pull",
        summary: t("Взять навык с хаба в работу"),
        usage: t("bb tools skills-pull <навык> [--to <папка>] [--host <машина>]"),
      },
      { name: "skills-move", summary: t("Перенести навык в категорию вручную"), usage: t('bb tools skills-move <навык> "Раздел/Подраздел"') },
      { name: "skills-classify", summary: t("Разложить навыки без категории"), usage: "bb tools skills-classify [--wait]" },
      {
        name: "skills-suggest",
        summary: t("Какой навык подходит к сообщению"),
        usage: "bb tools skills-suggest --message <text> [--prev-user <text>] [--prev-assistant <text>] [--thread <id>] [--json]",
      },
      {
        name: "skills-cards",
        summary: t("Карточки маршрутизации навыков"),
        usage: "bb tools skills-cards [--refresh] [--wait] [--json]",
      },
      {
        name: "skills-suggest-log",
        summary: t("Журнал подбора навыков"),
        usage: "bb tools skills-suggest-log [--limit N] [--json]",
      },
      { name: "skills-remove", summary: t("Убрать навык с хаба в архив"), usage: t("bb tools skills-remove <навык>") },
      { name: "skills-machines", summary: t("Копии навыков на машинах"), usage: "bb tools skills-machines [--json]" },
      {
        name: "skills-import",
        summary: t("Перенести на хаб навыки, которых там нет"),
        usage: t("bb tools skills-import --host <машина> [<навык>...] [--dry-run]"),
      },
      {
        name: "skills-cleanup",
        summary: t("Убрать копии навыков с машины в архив"),
        usage: t("bb tools skills-cleanup --host <машина> [--dry-run]"),
      },
      {
        name: "skills-hub-only",
        summary: t("Режим «только на хабе»: отчёт или прогон"),
        usage: t("bb tools skills-hub-only [--run] [--json]"),
      },
      {
        name: "plugins",
        summary: t("Установленные плагины BB по машинам"),
        usage: "bb tools plugins [--json]",
      },
      {
        name: "opencode",
        summary: t("Состояние моделей и провайдеров OpenCode на всех машинах"),
        usage: "bb tools opencode [--json]",
      },
      {
        name: "opencode-sync",
        summary: t("Синхронизировать конфигурацию OpenCode с эталона на другие машины"),
        usage: "bb tools opencode-sync [--from <host>] [--to <host>] [--dry-run] [--json]",
      },
      {
        name: "opencode-clean",
        summary: t("Очистить устаревшие провайдеры OpenCode"),
        usage: "bb tools opencode-clean [--host <id>] [--dry-run] [--json]",
      },
      {
        name: "opencode-set-default",
        summary: t("Выбрать предустановленную модель OpenCode для новых чатов BB и CLI"),
        usage: "bb tools opencode-set-default <modelId>",
      },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const dryRun = argv.includes("--dry-run");
      const withDifferent = argv.includes("--with-different");
      const withGateways = argv.includes("--with-gateways");
      const hostIndex = argv.indexOf("--host");
      const hostId = hostIndex === -1 ? null : (argv[hostIndex + 1] ?? null);
      const rest = argv.filter(
        (arg, index) =>
          !arg.startsWith("--") && (hostIndex === -1 || index !== hostIndex + 1),
      );
      const [command, ...args] = rest;
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value, null, 2) : text,
      });

      if (command !== undefined && command.startsWith("skills-") && !LEGACY_SKILL_COMMANDS.has(command)) {
        const callerHostId = await callerHost(ctx?.threadId);
        const cwd = ctx?.cwd;
        const skillArgs = argv
          .slice(argv.indexOf(command) + 1)
          .map((arg, index, list) => {
            const isPath = command === "skills-publish" && !arg.startsWith("--") && list[index - 1] !== "--host";
            return isPath && cwd && !path.isAbsolute(arg) && !arg.startsWith("~") ? path.join(cwd, arg) : arg;
          });
        const text = await skillsHub.cli(command, skillArgs, callerHostId, ctx?.threadId ?? null);
        if (text !== null) return { exitCode: 0, stdout: text };
      }
      switch (command) {
        case undefined:
        case "help":
          return { exitCode: 0, stdout: usage };
        case "status": {
          const current = await overview();
          return reply(current, renderStatus(current));
        }
        case "scan": {
          await Promise.all([scanAll(hostId), refreshMetaMcp()]);
          const current = await publish();
          return reply(current, renderStatus(current));
        }
        case "catalog": {
          const catalog = await readCatalog();
          return reply(
            catalog,
            catalog.length === 0
              ? t("Каталог пуст. Примите серверы: bb tools adopt <name>")
              : catalog
                  .map(
                    (entry) =>
                      `${entry.name}  [${entry.scope}]  ${entry.spec.transport}  ${entry.spec.command ?? entry.spec.url ?? ""}`,
                  )
                  .join("\n"),
          );
        }
        case "pending": {
          const current = await overview();
          return reply(
            current.pending,
            current.pending.length === 0
              ? t("Новых серверов нет.")
              : current.pending
                  .map((item) => {
                    const local = item.localOnly ? `  [${tp("локальный: {0}", translateDiagnostic(item.reason))}]` : "";
                    return `${item.name}  ← ${item.hostName}/${item.kind}${local}`;
                  })
                  .join("\n"),
          );
        }
        case "adopt": {
          if (args.length === 0) break;
          await adopt(args, null);
          const current = await publish();
          return reply(current.catalog, tp("Принято в каталог: {0}", args.join(", ")));
        }
        case "ignore": {
          if (args.length === 0) break;
          const ignored = new Set(await readIgnored());
          for (const name of args) ignored.add(name);
          await bb.storage.kv.set("ignored", [...ignored]);
          await publish();
          return reply({ ignored: [...ignored] }, tp("Скрыто: {0}", args.join(", ")));
        }
        case "unignore": {
          if (args.length === 0) break;
          const ignored = new Set(await readIgnored());
          for (const name of args) ignored.delete(name);
          await bb.storage.kv.set("ignored", [...ignored]);
          await publish();
          return reply({ ignored: [...ignored] }, tp("Возвращено: {0}", args.join(", ")));
        }
        case "plan": {
          const ops = await planOps(hostId, true);
          return reply(
            ops.map(({ server: _server, ...rest }) => rest),
            ops.length === 0
              ? t("Всё синхронно.")
              : ops
                  .map((op) => `${op.hostName} / ${op.kind}: ${op.action} ${op.name} (${op.reason})`)
                  .join("\n"),
          );
        }
        case "sync": {
          const result = await runSync(hostId, dryRun, withDifferent);
          return reply(
            result,
            `${dryRun ? t("Пробный запуск. ") : ""}${tp("Применено: {0}, ошибок: {1}", result.applied, result.failed)}` +
              (result.errors.length === 0 ? "" : `\n${result.errors.join("\n")}`),
          );
        }
        case "forget": {
          const name = args[0];
          if (name === undefined || args.length !== 1) break;
          const catalog = await readCatalog();
          if (!catalog.some((entry) => entry.name === name)) {
            return { exitCode: 1, stderr: tp("В каталоге нет записи {0}.", name) };
          }
          await writeCatalog(catalog.filter((entry) => entry.name !== name));
          const current = await publish();
          return reply(current.catalog, tp("Убрано из каталога: {0}. На машинах не тронуто.", name));
        }
        case "remove": {
          const name = args[0];
          if (name === undefined || args.length !== 1) break;
          const result = await runPurge(name, hostId, withGateways, dryRun);
          if (dryRun) {
            return reply(
              result,
              tp("Пробный запуск. Затронуло бы записей: {0}", result.removed) +
                (result.errors.length === 0 ? "" : `\n${result.errors.join("\n")}`),
            );
          }
          const catalog = await readCatalog();
          await writeCatalog(catalog.filter((entry) => entry.name !== name));
          const ignored = new Set(await readIgnored());
          ignored.add(name);
          await bb.storage.kv.set("ignored", [...ignored]);
          await publish();
          return reply(
            result,
            tp("Удалено записей: {0}, ошибок: {1}", result.removed, result.failed) +
              (result.errors.length === 0 ? "" : `\n${result.errors.join("\n")}`),
          );
        }
        case "probe": {
          const target = args[0] ?? null;
          const result = await runProbe(hostId, target);
          const current = await publish();
          const lines = current.probes
            .filter((item) => target === null || item.name === target)
            .map((item) => {
              const machine = current.hosts.find((host) => host.hostId === item.hostId)?.name ?? item.hostId;
              const status = item.ok
                ? `${t("отвечает")}${item.tools === null ? "" : tp(", инструментов {0}", item.tools)}`
                : tp("не отвечает: {0}", item.error ?? t("ошибка"));
              return `  ${item.name} (${machine} / ${item.kind}) — ${status}, ${tp("{0} мс", item.durationMs)}`;
            });
          if (result.checked === 0) {
            return reply(current.probes, t("Нечего проверять: серверов на машинах не найдено."));
          }
          return reply(
            current.probes,
            tp("Проверено {0}, не ответили {1}", result.checked, result.failed) +
              (lines.length === 0 ? "" : `\n${lines.join("\n")}`),
          );
        }
        case "enable":
        case "disable": {
          const name = args[0];
          if (name === undefined || args.length !== 1) break;
          const result = await runSetEnabled(name, hostId, command === "enable");
          return reply(
            result,
            tp("{0} в {1}", command === "enable" ? t("Включено") : t("Выключено"), plural(result.changed, ["конфиге", "конфигах", "конфигах"])) +
              (result.skipped === 0 ? "" : tp(", пропущено {0} (формат без флага выключения)", result.skipped)) +
              (result.errors.length === 0 ? "" : `\n${result.errors.join("\n")}`),
          );
        }
        case "auto": {
          const mode = args[0];
          if (mode !== "on" && mode !== "off") break;
          await bb.storage.kv.set("autoSync", mode === "on");
          await publish();
          return reply({ autoSync: mode === "on" }, tp("Автосинхронизация {0}", mode === "on" ? t("включена") : t("выключена")));
        }
        case "gateway-add": {
          const file = args[0];
          if (file === undefined || args.length !== 1) break;
          if (hostId === null) {
            return { exitCode: 1, stderr: t("Укажите машину: --host <id>") };
          }
          let text: string;
          try {
            text = await readFile(expandHome(file), "utf8");
          } catch (cause) {
            return {
              exitCode: 1,
              stderr: tp("Не удалось прочитать {0}: {1}", file, cause instanceof Error ? cause.message : String(cause)),
            };
          }
          const result = await runGatewayAdd(hostId, text);
          await publish();
          return reply(
            result,
            tp("За шлюз добавлено: {0}", result.added) +
              (result.replaced.length > 0 ? tp(", заменены: {0}", result.replaced.join(", ")) : "") +
              (result.backups.length > 0 ? `\n${tp("Бэкап: {0}", result.backups.join(", "))}` : "") +
              (result.errors.length === 0 ? "" : `\n${result.errors.join("\n")}`),
          );
        }
        case "lang": {
          const next = args[0];
          if (next === undefined) {
            return reply({ lang: currentLang }, tp(t("Язык: {0}. Переключить: bb tools lang ru|en"), currentLang));
          }
          if (!isLang(next) || args.length !== 1) {
            return { exitCode: 1, stderr: t("Укажите язык: ru или en") };
          }
          currentLang = next;
          setLang(next);
          await bb.storage.kv.set("lang", next);
          await publish();
          return reply(
            { lang: next },
            t("Язык переключён. Подписи настроек и команд обновятся после перезагрузки плагина."),
          );
        }
        case "skills":
        case "skills-adopt":
        case "skills-fanout":
        case "skills-backups":
        case "skills-restore":
        case "skills-sync":
          return {
            exitCode: 1,
            stderr: t("Канона навыков на машинах больше нет: навыки живут на хабе BB, плагин не пишет в папки навыков на машинах. Смотрите bb tools skills-hub."),
          };
        case "skills-legacy-unused": {
          const current = await overview();
          // Без флага показываем только то, что лежит мимо канона; с ним — сам
          // канон по машинам: одна строка на скилл, видно паритет целиком.
          if (argv.includes("--canon")) {
            const names = current.skills.map((view) => view.hostName);
            const lines = current.skillCanon.map((row) => {
              const cells = row.hosts
                .map((item, index) => {
                  const mark =
                    item.state === "same"
                      ? t("есть")
                      : item.state === "newer"
                        ? t("новее")
                        : item.state === "stale"
                          ? t("устарел")
                          : item.state === "differs"
                            ? t("отличается")
                            : t("нет");
                  return `${names[index] ?? item.hostId}: ${mark}`;
                })
                .join("  ");
              return `${row.name}${row.fromPlugin ? t(" (плагин)") : ""}${row.tooHeavy ? `  ${t("BB не примет")}` : ""}  ${cells}`;
            });
            const gaps = current.skillCanon.filter((row) => row.hosts.some((item) => item.state === "missing")).length;
            const differs = current.skillCanon.filter((row) =>
              row.hosts.some(
                (item) => item.state === "differs" || item.state === "newer" || item.state === "stale",
              ),
            ).length;
            const heavy = current.skillCanon.filter((row) => row.tooHeavy).length;
            return reply(
              current.skillCanon,
              current.skillCanon.length === 0
                ? t("Канон пуст или машины ещё не просканированы.")
                : `${lines.join("\n")}\n\n${tp("Всего {0}; не на всех машинах: {1}; расходятся: {2}; BB не примет: {3}", current.skillCanon.length, gaps, differs, heavy)}`,
            );
          }
          const rows = current.skills
            .filter((view) => hostId === null || view.hostId === hostId)
            .flatMap((view) =>
              view.rows.map((row) => ({ ...row, hostId: view.hostId, hostName: view.hostName })),
            );
          return reply(
            rows,
            rows.length === 0
              ? t("Скиллы вне канона не найдены.")
              : rows
                  .map(
                    (row) =>
                      `${row.name}  ← ${row.hostName} ${locationPath(row.locationId)}  [${row.state}]`,
                  )
                  .join("\n"),
          );
        }
        case "legacy-skills-adopt": {
          const [locationId, name] = args;
          if (locationId === undefined || name === undefined || args.length !== 2) break;
          if (hostId === null) {
            return { exitCode: 1, stderr: t("Укажите машину: --host <id>") };
          }
          const mode = argv.includes("--unlink")
            ? "unlink"
            : argv.includes("--delete")
              ? "delete"
              : argv.includes("--take")
                ? "take"
                : argv.includes("--link")
                  ? "link"
                  : "adopt";
          const outcome = await host.call("skills_adopt", { locationId, name, mode }, { hostId });
          if (!outcome.ok) {
            return { exitCode: 1, stderr: tp("Скилл {0}: {1}", name, t(outcome.error ?? "не удалось")) };
          }
          await scanAll(hostId);
          const current = await publish();
          const done =
            mode === "unlink"
              ? t("ссылка убрана")
              : mode === "delete"
                ? t("копия удалена")
                : mode === "link"
                  ? t("копия заменена каноном")
                  : t("перенесён в ~/.agents/skills");
          return reply({ ok: true }, tp("Скилл {0}: {1} ({2} в ожидании)", name, done, current.badge));
        }
        case "legacy-skills-fanout": {
          const result = await runSkillsRollout(hostId, dryRun, argv.includes("--all") ? true : undefined);
          const current = await overview();
          return reply(
            result,
            describeRollout({
              dryRun,
              canonEmpty: current.skillCanon.length === 0,
              notOnAllMachines: countSkillsNotOnAllMachines(current.skillCanon),
              promoted: result.promoted,
              promoteFailed: result.promoteFailed,
              applied: result.applied,
              failed: result.failed,
              skippedByPlugin: result.skippedByPlugin,
              errors: result.errors,
            }),
          );
        }
        case "legacy-skills-backups": {
          const result = await runSkillsBackups(hostId);
          return reply(
            result,
            result.backups.length === 0
              ? t("Архив пуст.")
              : result.backups
                  .map(
                    (item) =>
                      `${item.at}  ${item.name}  ${item.unique ? t("уникальная") : t("дубль")}  ${plural(item.files, ["файл", "файла", "файлов"])}  ${item.hostName}  ${t(item.reason)}\n  id: ${item.id}`,
                  )
                  .join("\n"),
          );
        }
        case "legacy-skills-restore": {
          const id = args[0];
          if (id === undefined || args.length !== 1) break;
          if (hostId === null) return { exitCode: 1, stderr: t("Укажите машину: --host <id>") };
          const result = await host.call("skills_backup_restore", { id }, { hostId });
          if (!result.ok) return { exitCode: 1, stderr: result.error ?? t("не удалось восстановить снимок") };
          await scanAll(hostId);
          await publish();
          return reply(result, result.message ?? t("Снимок восстановлен"));
        }
        case "plugins": {
          const current = await overview();
          const byAgent = new Map<string, CliPluginItem[]>();
          for (const p of current.plugins) {
            const list = byAgent.get(p.agentLabel) ?? [];
            list.push(p);
            byAgent.set(p.agentLabel, list);
          }

          const lines = [
            tp("Плагины CLI-агентов: {0} всего по {1} машинам", current.plugins.length, current.hosts.length),
            "",
          ];

          for (const [agentLabel, items] of byAgent) {
            lines.push(`${agentLabel} (${items.length}):`);
            for (const p of items) {
              const hostsInfo = Object.entries(p.hosts)
                .map(([_, h]) => `${h.hostName}: ${h.installed ? `${t("установлен")}${h.version ? ` v${h.version}` : ""}` : "—"}`)
                .join("; ");
              lines.push(`  • ${p.name} [${p.id}]${p.marketplace ? ` (${p.marketplace})` : ""}\n      ${hostsInfo}`);
            }
            lines.push("");
          }

          return reply(current.plugins, lines.join("\n").trimEnd());
        }
        case "opencode": {
          const current = await overview();
          const lines = [
            tp("OpenCode: машин {0}, провайдеров {1}, расхождений {2}", current.opencode.hosts.length, current.opencode.providers.length, current.opencode.drift.length),
            "",
            t("Машины:"),
            ...current.opencode.hosts.map((h) =>
              `  • ${h.hostName}: model=${h.model ?? "—"} small=${h.smallModel ?? "—"} ${t("активны")}=[${h.enabledProviders.join(", ")}] (${h.configPath ?? t("нет конфига")})`
            ),
            "",
            t("Провайдеры:"),
            ...current.opencode.providers.map((p) => {
              const presence = Object.entries(p.hosts)
                .map(([_, h]) => `${h.enabled ? t("включён") : h.configured ? t("настроен") : t("нет")}`)
                .join(" / ");
              return `  • ${p.name} (${p.id}): ${presence} ${p.isCanonical ? t("[канон]") : ""}${p.isStale ? t("[устаревший]") : ""}`;
            }),
          ];
          if (current.opencode.drift.length > 0) {
            lines.push("", t("Расхождения:"));
            for (const d of current.opencode.drift) {
              const h = current.opencode.hosts.find((x) => x.hostId === d.hostId)?.hostName ?? d.hostId;
              lines.push(`  ⚠ ${h}: ${d.description}`);
            }
          }
          return reply(current.opencode, lines.join("\n"));
        }
        case "opencode-sync": {
          const fromIdx = argv.indexOf("--from");
          const toIdx = argv.indexOf("--to");
          const sourceHostId = fromIdx === -1 ? null : argv[fromIdx + 1] ?? null;
          const targetHostId = toIdx === -1 ? null : argv[toIdx + 1] ?? null;
          const result = await runOpenCodeSync({
            sourceHostId,
            targetHostId,
            syncProviders: true,
            syncModels: true,
            syncEnabled: true,
            dryRun,
          });
          return reply(
            result,
            `OpenCode sync${dryRun ? " [dry-run]" : ""}: ${tp("синхронизировано машин {0}", result.synced)}` +
              (result.errors.length === 0 ? "" : `\n${tp("Ошибки: {0}", result.errors.join("\n"))}`),
          );
        }
        case "opencode-clean": {
          const result = await runOpenCodeClean({ hostId, dryRun });
          return reply(
            result,
            `OpenCode clean${dryRun ? " [dry-run]" : ""}: ${tp("удалено устаревших провайдеров {0}", result.removed)}` +
              (result.errors.length === 0 ? "" : `\n${tp("Ошибки: {0}", result.errors.join("\n"))}`),
          );
        }
        case "opencode-set-default": {
          const modelId = args[0];
          if (!modelId) {
            return { exitCode: 1, stderr: t("Укажите id модели: bb tools opencode-set-default <modelId>") };
          }
          const hostsList = await bb.sdk.hosts.list();
          let hostsUpdated = 0;
          for (const m of hostsList.filter((c) => c.status === "connected")) {
            const res = await host.call(
              "opencode_apply",
              { ops: [{ action: "set_models", model: modelId }], dryRun: false },
              { hostId: m.id },
            ).catch(() => null);
            if (res?.ok) hostsUpdated += 1;
          }
          await scanAll(null);
          await publish();
          return reply(
            { modelId, hostsUpdated },
            tp("Модель OpenCode: {0} (хосты: {1})", modelId, hostsUpdated),
          );
        }
      }
      return { exitCode: 1, stderr: usage };
    },
  });

  bb.log.info(`loaded: ${AGENTS.length} agent adapters, ${EXTRA_CLI_BINS.length} extra CLIs`);
}
