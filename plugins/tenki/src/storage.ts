import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import {
  tenkiLifecyclePhaseSchema,
  tenkiSessionStateSchema,
} from "./contract.js";

const RECORD_PREFIX = "sandbox:";
const CONTROLLER_KEY = "controller";
const QUARANTINE_PREFIX = "quarantine:";

export const tenkiControllerIdentitySchema = z
  .object({
    version: z.literal(1),
    controllerId: z.string().uuid(),
  })
  .strict();

export const tenkiSandboxRecordSchema = z
  .object({
    version: z.literal(1),
    sandboxId: z.string().min(1),
    name: z.string().min(1),
    hostId: z.string().min(1).nullable(),
    hostName: z.string().min(1).nullable(),
    phase: tenkiLifecyclePhaseSchema,
    lastState: tenkiSessionStateSchema,
    cpuCores: z.number().int().positive(),
    memoryMb: z.number().int().positive(),
    diskSizeGb: z.number().int().positive(),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
    lastError: z.string().nullable(),
  })
  .strict();

export type TenkiSandboxRecord = z.infer<typeof tenkiSandboxRecordSchema>;

function recordKey(sandboxId: string): string {
  return `${RECORD_PREFIX}${sandboxId}`;
}

export class TenkiSandboxStore {
  private controllerIdPromise: Promise<string> | undefined;

  constructor(private readonly kv: PluginKvStorage) {}

  controllerId(): Promise<string> {
    if (this.controllerIdPromise === undefined) {
      const pending = this.loadOrCreateControllerId();
      this.controllerIdPromise = pending;
      void pending.catch(() => {
        if (this.controllerIdPromise === pending) {
          this.controllerIdPromise = undefined;
        }
      });
    }
    return this.controllerIdPromise;
  }

  async put(record: TenkiSandboxRecord): Promise<void> {
    await this.kv.set(recordKey(record.sandboxId), record);
  }

  async get(sandboxId: string): Promise<TenkiSandboxRecord> {
    const value = await this.kv.get(recordKey(sandboxId));
    if (value === undefined) {
      throw new Error(`Tenki sandbox ${sandboxId} is not managed by this BB`);
    }
    return tenkiSandboxRecordSchema.parse(value);
  }

  async scan(): Promise<TenkiSandboxRecord[]> {
    const keys = await this.kv.list(RECORD_PREFIX);
    const records: TenkiSandboxRecord[] = [];
    for (const key of keys) {
      const value = await this.kv.get(key);
      const parsed = tenkiSandboxRecordSchema.safeParse(value);
      if (parsed.success) {
        records.push(parsed.data);
        continue;
      }
      try {
        await this.kv.set(
          `${QUARANTINE_PREFIX}${key.slice(RECORD_PREFIX.length)}`,
          {
            version: 1,
            originalKey: key,
            value: value ?? null,
          },
        );
        await this.kv.delete(key);
      } catch {
        // A malformed row must not prevent discovery of remote sessions that
        // may still be billable. A later scan retries the quarantine.
      }
    }
    records.sort((left, right) => left.createdAt - right.createdAt);
    return records;
  }

  async delete(sandboxId: string): Promise<void> {
    await this.kv.delete(recordKey(sandboxId));
  }

  private async loadOrCreateControllerId(): Promise<string> {
    const existing = await this.kv.get(CONTROLLER_KEY);
    if (existing !== undefined) {
      return tenkiControllerIdentitySchema.parse(existing).controllerId;
    }
    const controllerId = randomUUID();
    await this.kv.set(CONTROLLER_KEY, { version: 1, controllerId });
    return controllerId;
  }
}
