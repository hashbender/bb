import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  SessionState,
  TenkiClient,
  TenkiClientFactory,
  TenkiManagedSession,
} from "./client.js";
import { isMissingSessionError, sessionFromCreateError } from "./client.js";
import type { TenkiSandboxView } from "./contract.js";
import type { TenkiConfiguration } from "./settings.js";
import { TenkiSandboxStore, type TenkiSandboxRecord } from "./storage.js";

const CREATE_TIMEOUT_MS = 3 * 60 * 1_000;
const COMMAND_TIMEOUT_MS = 6 * 60 * 1_000;
const RESUME_TIMEOUT_MS = 3 * 60 * 1_000;
const HOST_RECONNECT_TIMEOUT_MS = 2 * 60 * 1_000;
const DISPOSE_DRAIN_TIMEOUT_MS = 4_000;
const POLL_INTERVAL_MS = 500;
const ENROLLMENT_CODE_MIN_VALIDITY_MS = COMMAND_TIMEOUT_MS + 60 * 1_000;
const INSTALLER_PATH = "/tmp/bb-install.sh";
const GUEST_DATA_DIR = "/home/tenki/.bb-tenki";

const machineCodeSchema = z
  .object({
    code: z.string().min(1),
    expiresAt: z.number().int().positive(),
    serverUrl: z.string().url(),
  })
  .strict();

const connectStatusSchema = z
  .object({
    paired: z.boolean(),
    url: z.string().url().nullable(),
  })
  .passthrough();

type TenkiServiceBb = Pick<BbPluginApi, "sdk">;

export interface TenkiSettingsSource {
  get(): Promise<TenkiConfiguration>;
}

export interface CreateTenkiServiceOptions {
  bb: TenkiServiceBb;
  clientFactory: TenkiClientFactory;
  pluginId: string;
  settings: TenkiSettingsSource;
  store: TenkiSandboxStore;
  now?: () => number;
}

class OperationQueue {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async drain(): Promise<void> {
    await this.tail;
  }
}

function defaultSandboxName(now: number): string {
  return `bb-tenki-${new Date(now)
    .toISOString()
    .replace(/[^0-9]/gu, "")
    .slice(0, 14)}`;
}

function replaceAll(value: string, secret: string): string {
  return secret.length === 0 ? value : value.split(secret).join("[redacted]");
}

export function sanitizedErrorMessage(
  error: unknown,
  secrets: readonly string[] = [],
): string {
  let message = error instanceof Error ? error.message : "Unexpected error";
  for (const secret of secrets) message = replaceAll(message, secret);
  message = message.replace(
    /\b(?:tk|bbcm|bbde|bbdh|bbc)_[A-Za-z0-9._-]+\b/gu,
    "[redacted]",
  );
  return message.slice(0, 500);
}

function commandSucceeded(result: {
  status: string;
  exitCode: number;
}): boolean {
  return result.status === "SUCCEEDED" && result.exitCode === 0;
}

function assertCommandSucceeded(
  description: string,
  result: { status: string; exitCode: number },
): void {
  if (!commandSucceeded(result)) {
    throw new Error(
      `${description} failed (${result.status}, exit code ${result.exitCode})`,
    );
  }
}

function isNotFoundError(error: unknown): boolean {
  if (
    z
      .object({ status: z.literal(404) })
      .passthrough()
      .safeParse(error).success
  ) {
    return true;
  }
  return error instanceof Error && /^HTTP 404(?:\b|:)/u.test(error.message);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timeout = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

function provisionalRecord(
  session: TenkiManagedSession,
  now: number,
): TenkiSandboxRecord {
  return {
    version: 1,
    sandboxId: session.id,
    name: session.name,
    hostId: null,
    hostName: null,
    phase: "provisioning",
    lastState: session.state,
    cpuCores: session.cpuCores,
    memoryMb: session.memoryMb,
    diskSizeGb: session.diskSizeGb,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
}

function updateFromSession(
  record: TenkiSandboxRecord,
  session: TenkiManagedSession,
  now: number,
): TenkiSandboxRecord {
  return {
    ...record,
    name: session.name,
    lastState: session.state,
    cpuCores: session.cpuCores,
    memoryMb: session.memoryMb,
    diskSizeGb: session.diskSizeGb,
    updatedAt: now,
  };
}

function viewFromRecord(
  record: TenkiSandboxRecord,
  host: { name: string; status: "connected" | "disconnected" } | null,
): TenkiSandboxView {
  return {
    sandboxId: record.sandboxId,
    name: record.name,
    hostId: record.hostId,
    hostName: host?.name ?? record.hostName,
    hostStatus: host?.status ?? null,
    state: record.lastState,
    phase: record.phase,
    cpuCores: record.cpuCores,
    memoryMb: record.memoryMb,
    diskSizeGb: record.diskSizeGb,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastError: record.lastError,
  };
}

export class TenkiService {
  private readonly bb: TenkiServiceBb;
  private readonly clientFactory: TenkiClientFactory;
  private readonly pluginId: string;
  private readonly settings: TenkiSettingsSource;
  private readonly store: TenkiSandboxStore;
  private readonly now: () => number;
  private readonly operationQueue = new OperationQueue();
  private readonly lifetime = new AbortController();
  private readonly activeClients = new Set<TenkiClient>();

  constructor(options: CreateTenkiServiceOptions) {
    this.bb = options.bb;
    this.clientFactory = options.clientFactory;
    this.pluginId = options.pluginId;
    this.settings = options.settings;
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  async create(
    input: { name?: string },
    signal?: AbortSignal,
  ): Promise<TenkiSandboxView> {
    const operationSignal = this.operationSignal(signal);
    return this.runExclusive(() => {
      operationSignal.throwIfAborted();
      return this.createManaged(input, operationSignal);
    });
  }

  private async createManaged(
    input: { name?: string },
    signal: AbortSignal,
  ): Promise<TenkiSandboxView> {
    const configuration = await this.settings.get();
    const secrets = [configuration.apiKey];
    const controllerId = await this.store.controllerId();
    const connectStatus = await this.bb.sdk.plugins.callRpc({
      pluginId: "connect",
      method: "status",
      input: null,
      outputSchema: connectStatusSchema,
    });
    if (!connectStatus.paired || connectStatus.url === null) {
      throw new Error(
        "BB Connect is not paired; pair this server with getbb.app before creating a Tenki sandbox",
      );
    }
    const client = this.openClient(configuration);
    let session: TenkiManagedSession | null = null;
    let record: TenkiSandboxRecord | null = null;
    const operationId = randomUUID();
    try {
      const createdAt = this.now();
      session = await client.create({
        name: input.name ?? defaultSandboxName(createdAt),
        allowInbound: false,
        allowOutbound: true,
        sticky: false,
        maxDurationMs: configuration.maxDurationMs,
        pauseRetentionMs: configuration.pauseRetentionMs,
        cpuCores: 2,
        memoryMb: 4096,
        diskSizeGb: 10,
        tags: ["bb"],
        metadata: {
          "bb.plugin": this.pluginId,
          "bb.controllerId": controllerId,
          "bb.operationId": operationId,
        },
        waitReady: false,
      });
      record = provisionalRecord(session, createdAt);
      await this.store.put(record);
      await session.waitReady(CREATE_TIMEOUT_MS, signal);
      await session.refresh();
      record = updateFromSession(record, session, this.now());
      await this.store.put(record);

      assertCommandSucceeded(
        "Tenki sandbox preflight",
        await session.exec("sh", {
          args: [
            "-lc",
            "node -e 'const [major, minor] = process.versions.node.split(\".\").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)' && command -v npm >/dev/null && command -v curl >/dev/null",
          ],
          timeoutMs: 30_000,
          signal,
        }),
      );

      assertCommandSucceeded(
        "BB installer download",
        await session.exec("curl", {
          args: [
            "-fL",
            "--connect-timeout",
            "10",
            "--max-time",
            "60",
            "--retry",
            "2",
            "-o",
            INSTALLER_PATH,
            `${connectStatus.url.replace(/\/$/u, "")}/install.sh`,
          ],
          timeoutMs: 90_000,
          signal,
        }),
      );

      const machineCode = await this.bb.sdk.plugins.callRpc({
        pluginId: "connect",
        method: "createMachineCode",
        input: null,
        outputSchema: machineCodeSchema,
      });
      secrets.push(machineCode.code);
      const join = await this.bb.sdk.hosts.createJoinCode();
      secrets.push(join.joinCode);
      record = {
        ...record,
        hostId: join.hostId,
        updatedAt: this.now(),
      };
      await this.store.put(record);
      if (
        Math.min(machineCode.expiresAt, join.expiresAt) - this.now() <
        ENROLLMENT_CODE_MIN_VALIDITY_MS
      ) {
        throw new Error(
          "BB enrollment codes expire too soon to start setup safely",
        );
      }
      assertCommandSucceeded(
        "BB machine enrollment",
        await session.exec("sh", {
          args: [
            INSTALLER_PATH,
            "--join-code",
            join.joinCode,
            "--host-id",
            join.hostId,
            "--server",
            machineCode.serverUrl,
            "--machine-code",
            machineCode.code,
          ],
          env: {
            BB_DATA_DIR: GUEST_DATA_DIR,
            BB_INSTALL_SKIP_SERVICE: "1",
          },
          timeoutMs: COMMAND_TIMEOUT_MS,
          signal,
        }),
      );

      const enrolledHost = await this.bb.sdk.hosts.get({ hostId: join.hostId });
      if (enrolledHost.status !== "connected") {
        throw new Error(
          "BB machine enrollment completed but the host is disconnected",
        );
      }
      const renamedHost = await this.bb.sdk.hosts.update({
        hostId: join.hostId,
        name: record.name,
      });
      record = {
        ...updateFromSession(record, session, this.now()),
        hostName: renamedHost.name,
        phase: "ready",
        lastError: null,
      };
      await this.store.put(record);
      return viewFromRecord(record, renamedHost);
    } catch (error) {
      session ??= sessionFromCreateError(error);
      if (session === null) {
        try {
          session = await this.findRemoteByOperation(
            client,
            controllerId,
            operationId,
          );
        } catch {
          // Preserve the primary create error. A later list reconciles any
          // session that Tenki admitted under this plugin's metadata.
        }
      }
      if (session !== null && record === null) {
        record = provisionalRecord(session, this.now());
        try {
          await this.store.put(record);
        } catch {
          // Remote cleanup must still run when local persistence is unhealthy.
        }
      }
      const primaryMessage = sanitizedErrorMessage(error, secrets);
      const cleanupErrors = await this.cleanupFailedCreate(session, record);
      const suffix =
        cleanupErrors.length === 0
          ? ""
          : `; cleanup still needed: ${cleanupErrors.join(", ")}`;
      throw new Error(`${primaryMessage}${suffix}`);
    } finally {
      this.closeClient(client);
    }
  }

  async list(): Promise<TenkiSandboxView[]> {
    return this.runExclusive(() => this.listManaged());
  }

  private async listManaged(): Promise<TenkiSandboxView[]> {
    const configuration = await this.settings.get();
    const controllerId = await this.store.controllerId();
    const client = this.openClient(configuration);
    let records: TenkiSandboxRecord[];
    try {
      records = await this.reconcileRemoteSessions(client, controllerId);
    } finally {
      this.closeClient(client);
    }
    return Promise.all(
      records.map(async (record) =>
        viewFromRecord(record, await this.hostFor(record)),
      ),
    );
  }

  async status(sandboxId: string): Promise<TenkiSandboxView> {
    return this.runExclusive(async () => {
      let record = await this.store.get(sandboxId);
      if (record.phase !== "terminated") {
        const configuration = await this.settings.get();
        const client = this.openClient(configuration);
        try {
          const session = await client.get(sandboxId);
          await session.refresh();
          record = updateFromSession(record, session, this.now());
          if (
            session.state === "TERMINATED" ||
            session.state === "TERMINATING"
          ) {
            record = { ...record, phase: "cleanup-needed" };
          }
          await this.store.put(record);
        } catch (error) {
          if (!isMissingSessionError(error)) throw error;
          record = {
            ...record,
            phase: "cleanup-needed",
            lastState: "TERMINATED",
            updatedAt: this.now(),
          };
          await this.store.put(record);
        } finally {
          this.closeClient(client);
        }
      }
      return viewFromRecord(record, await this.hostFor(record));
    });
  }

  async pause(
    sandboxId: string,
    signal?: AbortSignal,
  ): Promise<TenkiSandboxView> {
    const operationSignal = this.operationSignal(signal);
    return this.runExclusive(async () => {
      operationSignal.throwIfAborted();
      let record = await this.store.get(sandboxId);
      if (record.phase !== "ready") {
        throw new Error(
          `Tenki sandbox ${sandboxId} cannot pause while ${record.phase}`,
        );
      }
      const configuration = await this.settings.get();
      const client = this.openClient(configuration);
      try {
        const session = await client.get(sandboxId);
        await session.refresh();
        if (session.state === "RUNNING") {
          await session.pause();
        } else if (session.state !== "PAUSED" && session.state !== "PAUSING") {
          throw new Error(
            `Tenki sandbox ${sandboxId} cannot pause from ${session.state}`,
          );
        }
        await this.waitForSessionState(session, "PAUSED", operationSignal);
        record = updateFromSession(record, session, this.now());
        await this.store.put(record);
      } finally {
        this.closeClient(client);
      }
      return viewFromRecord(record, await this.hostFor(record));
    });
  }

  async resume(
    sandboxId: string,
    signal?: AbortSignal,
  ): Promise<TenkiSandboxView> {
    const operationSignal = this.operationSignal(signal);
    return this.runExclusive(async () => {
      operationSignal.throwIfAborted();
      let record = await this.store.get(sandboxId);
      if (record.phase !== "ready" && record.phase !== "resuming") {
        throw new Error(
          `Tenki sandbox ${sandboxId} cannot resume while ${record.phase}`,
        );
      }
      if (record.hostId === null) {
        throw new Error(`Tenki sandbox ${sandboxId} has no enrolled BB host`);
      }
      const hostId = record.hostId;
      const configuration = await this.settings.get();
      const client = this.openClient(configuration);
      try {
        const session = await client.get(sandboxId);
        await session.refresh();
        if (session.state === "USER_SHUTDOWN") {
          throw new Error(
            "A user-shutdown Tenki sandbox cannot restore the unsupervised BB daemon; terminate it and create a new sandbox",
          );
        }
        record = {
          ...updateFromSession(record, session, this.now()),
          phase: "resuming",
        };
        await this.store.put(record);
        if (session.state === "PAUSED") {
          await session.resume();
        }
        if (session.state !== "RUNNING") {
          await session.waitResumed(RESUME_TIMEOUT_MS, operationSignal);
        }
        record = updateFromSession(record, session, this.now());
        await this.store.put(record);
      } finally {
        this.closeClient(client);
      }
      let host: { name: string; status: "connected" | "disconnected" };
      try {
        host = await this.waitForHostStatus(
          hostId,
          "connected",
          operationSignal,
        );
      } catch (error) {
        record = {
          ...record,
          phase: "resuming",
          updatedAt: this.now(),
          lastError: sanitizedErrorMessage(error),
        };
        await this.store.put(record);
        throw error;
      }
      record = {
        ...record,
        phase: "ready",
        updatedAt: this.now(),
        lastError: null,
      };
      await this.store.put(record);
      return viewFromRecord(record, host);
    });
  }

  async terminate(sandboxId: string): Promise<{ ok: true }> {
    return this.runExclusive(async () => {
      let record = await this.store.get(sandboxId);
      if (record.phase === "terminated") return { ok: true };

      const cleanupErrors: string[] = [];
      let tenkiTerminated = record.lastState === "TERMINATED";
      const configuration = await this.settings.get();
      const client = this.openClient(configuration);
      try {
        try {
          const session = await client.get(sandboxId);
          await session.refresh();
          record = updateFromSession(record, session, this.now());
          await session.closeIfOpen();
          tenkiTerminated = true;
        } catch (error) {
          if (isMissingSessionError(error)) {
            tenkiTerminated = true;
          } else {
            cleanupErrors.push("Tenki session termination failed");
          }
        }
      } finally {
        this.closeClient(client);
      }
      if (!tenkiTerminated) {
        record = {
          ...record,
          phase: "cleanup-needed",
          updatedAt: this.now(),
          lastError: cleanupErrors.join(", "),
        };
        await this.store.put(record);
        throw new Error(cleanupErrors.join(", "));
      }

      record = {
        ...record,
        phase: "cleanup-needed",
        lastState: "TERMINATED",
        updatedAt: this.now(),
      };
      await this.store.put(record);
      if (record.hostId !== null) {
        try {
          await this.bb.sdk.hosts.delete({ hostId: record.hostId });
        } catch (error) {
          if (!isNotFoundError(error)) {
            cleanupErrors.push("BB host removal failed");
          }
        }
        if (cleanupErrors.length === 0) {
          record = {
            ...record,
            hostId: null,
            updatedAt: this.now(),
          };
          await this.store.put(record);
        }
      }
      if (cleanupErrors.length > 0) {
        record = {
          ...record,
          phase: "cleanup-needed",
          updatedAt: this.now(),
          lastError: cleanupErrors.join(", "),
        };
        await this.store.put(record);
        throw new Error(cleanupErrors.join(", "));
      }
      record = {
        ...record,
        hostId: null,
        phase: "terminated",
        lastState: "TERMINATED",
        updatedAt: this.now(),
        lastError: null,
      };
      await this.store.put(record);
      return { ok: true };
    });
  }

  async dispose(): Promise<void> {
    this.lifetime.abort(new Error("Tenki plugin is reloading"));
    for (const client of [...this.activeClients]) this.closeClient(client);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.operationQueue.drain(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DISPOSE_DRAIN_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.operationQueue.run(async () => {
      this.lifetime.signal.throwIfAborted();
      return operation();
    });
  }

  private operationSignal(signal?: AbortSignal): AbortSignal {
    return signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([signal, this.lifetime.signal]);
  }

  private openClient(configuration: TenkiConfiguration): TenkiClient {
    this.lifetime.signal.throwIfAborted();
    const client = this.clientFactory(configuration);
    this.activeClients.add(client);
    return client;
  }

  private closeClient(client: TenkiClient): void {
    if (this.activeClients.delete(client)) client.close();
  }

  private async cleanupFailedCreate(
    session: TenkiManagedSession | null,
    record: TenkiSandboxRecord | null,
  ): Promise<string[]> {
    const cleanupErrors: string[] = [];
    let tenkiTerminated = session === null;
    if (session !== null) {
      try {
        await session.closeIfOpen();
        tenkiTerminated = true;
      } catch (error) {
        if (isMissingSessionError(error)) {
          tenkiTerminated = true;
        } else {
          cleanupErrors.push("Tenki session termination failed");
        }
      }
    }
    if (
      tenkiTerminated &&
      record?.hostId !== null &&
      record?.hostId !== undefined
    ) {
      try {
        await this.bb.sdk.hosts.delete({ hostId: record.hostId });
      } catch (error) {
        if (!isNotFoundError(error)) {
          cleanupErrors.push("BB host removal failed");
        }
      }
    }
    if (record !== null) {
      if (cleanupErrors.length === 0) {
        try {
          await this.store.delete(record.sandboxId);
        } catch {
          cleanupErrors.push("local lifecycle record removal failed");
        }
      } else {
        try {
          await this.store.put({
            ...record,
            phase: "cleanup-needed",
            lastState: session?.state ?? record.lastState,
            updatedAt: this.now(),
            lastError: cleanupErrors.join(", "),
          });
        } catch {
          cleanupErrors.push("local lifecycle record update failed");
        }
      }
    }
    return cleanupErrors;
  }

  private async findRemoteByOperation(
    client: TenkiClient,
    controllerId: string,
    operationId: string,
  ): Promise<TenkiManagedSession | null> {
    const sessions = await client.list({ tags: ["bb"] });
    return (
      sessions.find(
        (session) =>
          session.metadata["bb.plugin"] === this.pluginId &&
          session.metadata["bb.controllerId"] === controllerId &&
          session.metadata["bb.operationId"] === operationId,
      ) ?? null
    );
  }

  private async reconcileRemoteSessions(
    client: TenkiClient,
    controllerId: string,
  ): Promise<TenkiSandboxRecord[]> {
    const sessions = await client.list({ tags: ["bb"] });
    const records = await this.store.scan();
    const known = new Map(records.map((record) => [record.sandboxId, record]));
    const ownedRemoteIds = new Set<string>();
    for (const session of sessions) {
      if (
        session.metadata["bb.plugin"] !== this.pluginId ||
        session.metadata["bb.controllerId"] !== controllerId
      ) {
        continue;
      }
      ownedRemoteIds.add(session.id);
      const existing = known.get(session.id);
      if (existing?.phase === "terminated") {
        continue;
      }
      let updated: TenkiSandboxRecord =
        existing === undefined
          ? {
              ...provisionalRecord(session, this.now()),
              phase: "cleanup-needed",
              lastError:
                "Recovered a Tenki sandbox that was admitted before BB could finish recording it",
            }
          : {
              ...updateFromSession(existing, session, this.now()),
            };
      if (session.state === "TERMINATED" || session.state === "TERMINATING") {
        updated = { ...updated, phase: "cleanup-needed" };
      } else if (updated.phase === "provisioning") {
        updated = {
          ...updated,
          phase: "cleanup-needed",
          lastError:
            updated.lastError ??
            "Tenki provisioning did not finish before BB lost its active operation",
        };
      }
      known.set(session.id, updated);
      await this.store.put(updated);
    }
    for (const [sandboxId, record] of known) {
      if (record.phase === "terminated" || ownedRemoteIds.has(sandboxId)) {
        continue;
      }
      const updated: TenkiSandboxRecord = {
        ...record,
        phase: "cleanup-needed",
        lastState: "TERMINATED",
        updatedAt: this.now(),
        lastError:
          record.lastError ??
          "Tenki no longer reports this sandbox; BB host cleanup is required",
      };
      known.set(sandboxId, updated);
      await this.store.put(updated);
    }
    return [...known.values()].sort(
      (left, right) => left.createdAt - right.createdAt,
    );
  }

  private async hostFor(record: TenkiSandboxRecord): Promise<{
    name: string;
    status: "connected" | "disconnected";
  } | null> {
    if (record.hostId === null) return null;
    try {
      const host = await this.bb.sdk.hosts.get({ hostId: record.hostId });
      return { name: host.name, status: host.status };
    } catch {
      return null;
    }
  }

  private async waitForHostStatus(
    hostId: string,
    target: "connected" | "disconnected",
    signal?: AbortSignal,
  ): Promise<{ name: string; status: "connected" | "disconnected" }> {
    const deadline = Date.now() + HOST_RECONNECT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const host = await this.bb.sdk.hosts.get({ hostId });
      if (host.status === target) {
        return { name: host.name, status: host.status };
      }
      await sleep(POLL_INTERVAL_MS, signal);
    }
    throw new Error(`BB host ${hostId} did not become ${target} after resume`);
  }

  private async waitForSessionState(
    session: TenkiManagedSession,
    target: SessionState,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + RESUME_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await session.refresh();
      if (session.state === target) return;
      if (session.state === "TERMINATED" || session.state === "TERMINATING") {
        throw new Error(`Tenki sandbox entered ${session.state}`);
      }
      await sleep(POLL_INTERVAL_MS, signal);
    }
    throw new Error(`Tenki sandbox did not become ${target}`);
  }
}
