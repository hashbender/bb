import type { BbPluginApi, PluginSettingDescriptors } from "@get-bb/plugin-sdk";

export const TENKI_SETTING_DESCRIPTORS = {
  apiKey: {
    type: "string",
    label: "Tenki API key",
    description: "Workspace API key used only by the server-side Tenki plugin.",
    secret: true,
  },
  maxDurationMinutes: {
    type: "string",
    label: "Maximum sandbox lifetime (minutes)",
    description:
      "Hard lifetime cap for each sandbox, from 30 minutes through 24 hours.",
    default: "120",
  },
  pauseRetentionMinutes: {
    type: "string",
    label: "Paused-state retention (minutes)",
    description:
      "How long Tenki retains a paused sandbox, from 60 minutes through 7 days.",
    default: "1440",
  },
} as const satisfies PluginSettingDescriptors;

export interface TenkiConfiguration {
  apiKey: string;
  maxDurationMs: number;
  pauseRetentionMs: number;
}

function minutesToMs(
  raw: string,
  label: string,
  minimum: number,
  maximum: number,
): number {
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) {
    throw new Error(`${label} must be a base-10 integer`);
  }
  const minutes = Number(trimmed);
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < minimum ||
    minutes > maximum
  ) {
    throw new Error(`${label} must be from ${minimum} through ${maximum}`);
  }
  return minutes * 60 * 1_000;
}

export function registerTenkiSettings(bb: Pick<BbPluginApi, "settings">): {
  get(): Promise<TenkiConfiguration>;
  isConfigured(): Promise<boolean>;
} {
  const handle = bb.settings.define(TENKI_SETTING_DESCRIPTORS);
  return {
    async get() {
      const values = await handle.get();
      const apiKey = values.apiKey?.trim();
      if (!apiKey) {
        throw new Error(
          "Tenki API key is not configured; run `bb plugin config tenki set apiKey <key>` and reload the plugin",
        );
      }
      return {
        apiKey,
        maxDurationMs: minutesToMs(
          values.maxDurationMinutes,
          "Maximum sandbox lifetime",
          30,
          24 * 60,
        ),
        pauseRetentionMs: minutesToMs(
          values.pauseRetentionMinutes,
          "Paused-state retention",
          60,
          7 * 24 * 60,
        ),
      };
    },
    async isConfigured() {
      const values = await handle.get();
      return Boolean(values.apiKey?.trim());
    },
  };
}
