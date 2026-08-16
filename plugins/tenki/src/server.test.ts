import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import type {
  CreateOptions,
  ExecOptions,
  ExecResult,
  SessionState,
  TenkiClient,
  TenkiManagedSession,
} from "./client.js";
import { superviseTenkiProcess, tenkiClientOptions } from "./client.js";
import { createTenkiPlugin } from "../server.js";
import { TENKI_SETTING_DESCRIPTORS } from "./settings.js";
import {
  tenkiControllerIdentitySchema,
  tenkiSandboxRecordSchema,
} from "./storage.js";

function successResult(command: string, args: string[] = []): ExecResult {
  return {
    sessionId: "sandbox-1",
    command,
    args,
    status: "SUCCEEDED",
    exitCode: 0,
    durationMs: 1,
    outputs: [],
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
  };
}

function waitWithSignal(
  promise: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function controlledProcess() {
  let finish!: (result: {
    exitCode: number;
    stdout: Uint8Array;
    stderr: Uint8Array;
    signal?: string;
    durationMs?: number;
  }) => void;
  const result = new Promise<{
    exitCode: number;
    stdout: Uint8Array;
    stderr: Uint8Array;
    signal?: string;
    durationMs?: number;
  }>((resolve) => {
    finish = resolve;
  });
  let killCount = 0;
  const process = Object.assign(result, {
    pid: Promise.resolve(42),
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    stdin: new WritableStream<Uint8Array>(),
    async signal(signal: string) {
      finish({
        exitCode: 137,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        signal,
      });
    },
    async kill() {
      killCount += 1;
      finish({
        exitCode: 137,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        signal: "KILL",
      });
    },
  });
  return { process, killCount: () => killCount };
}

class FakeSession implements TenkiManagedSession {
  readonly id = "sandbox-1";
  readonly name = "demo";
  state: SessionState = "RUNNING";
  readonly cpuCores = 2;
  readonly memoryMb = 4096;
  readonly diskSizeGb = 10;
  metadata: Record<string, string> = {
    "bb.plugin": "tenki",
    "bb.operationId": "operation-1",
  };
  readonly execCalls: Array<{
    command: string;
    options: ExecOptions | undefined;
  }> = [];
  closeCount = 0;
  resumeCount = 0;
  failCloseOnce = false;
  failCommand: string | null = null;
  waitReadyGate: Promise<void> | null = null;
  onWaitReady: (() => void) | null = null;
  closeGate: Promise<void> | null = null;
  onClose: (() => void) | null = null;
  closeResultState: SessionState = "TERMINATED";

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    this.execCalls.push({ command, options });
    if (command === this.failCommand) {
      return {
        ...successResult(command, options?.args),
        status: "FAILED",
        exitCode: 1,
      };
    }
    return successResult(command, options?.args);
  }

  async refresh(): Promise<void> {}

  async waitReady(_timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    this.onWaitReady?.();
    if (this.waitReadyGate !== null) {
      await waitWithSignal(this.waitReadyGate, signal);
    }
    this.state = "RUNNING";
  }

  async pause(): Promise<void> {
    this.state = "PAUSED";
  }

  async resume(): Promise<void> {
    this.resumeCount += 1;
    this.state = "RUNNING";
  }

  async waitResumed(): Promise<void> {
    this.state = "RUNNING";
  }

  async closeIfOpen(): Promise<void> {
    this.onClose?.();
    if (this.closeGate !== null) await this.closeGate;
    if (this.failCloseOnce) {
      this.failCloseOnce = false;
      throw new Error("temporary Tenki failure");
    }
    if (this.state !== "TERMINATED") this.closeCount += 1;
    this.state = this.closeResultState;
  }
}

class FakeClient implements TenkiClient {
  createdOptions: CreateOptions | null = null;
  closeCount = 0;
  includeSessionInList = true;
  createGate: Promise<void> | null = null;
  onCreate: (() => void) | null = null;
  listGate: Promise<void> | null = null;
  onList: (() => void) | null = null;
  listCount = 0;

  constructor(readonly session = new FakeSession()) {}

  async create(options: CreateOptions): Promise<TenkiManagedSession> {
    this.createdOptions = options;
    this.session.metadata = { ...options.metadata };
    this.onCreate?.();
    if (this.createGate !== null) await this.createGate;
    return this.session;
  }

  async get(sessionId: string): Promise<TenkiManagedSession> {
    if (sessionId !== this.session.id) throw new Error("not found");
    return this.session;
  }

  async list(): Promise<TenkiManagedSession[]> {
    this.listCount += 1;
    this.onList?.();
    if (this.listGate !== null) await this.listGate;
    return this.includeSessionInList ? [this.session] : [];
  }

  close(): void {
    this.closeCount += 1;
  }
}

const hosts = {
  connected: {
    id: "host-1",
    name: "tenki",
    type: "persistent" as const,
    status: "connected" as const,
    maxPermissionMode: "full" as const,
    lastSeenAt: 1,
    lastRejectedProtocolVersion: null,
    createdAt: 1,
    updatedAt: 1,
  },
  renamed: {
    id: "host-1",
    name: "demo",
    type: "persistent" as const,
    status: "connected" as const,
    maxPermissionMode: "full" as const,
    lastSeenAt: 1,
    lastRejectedProtocolVersion: null,
    createdAt: 1,
    updatedAt: 1,
  },
};

function configuredHost(options: {
  client: FakeClient;
  deleteHost?: () => unknown;
  joinCodeValidityMs?: number;
  machineCodeError?: Error;
  machineCodeValidityMs?: number;
  onJoinCode?: () => void;
  paired?: boolean;
}): FakePluginHost {
  const host = createFakePluginHost({
    pluginId: "tenki",
    settings: {
      apiKey: "tk_super_secret",
    },
    sdk: {
      plugins: {
        callRpc: async (args) => {
          if (args.method === "status") {
            const paired = options.paired ?? true;
            return {
              paired,
              url: paired ? "https://example.getbb.app" : null,
            };
          }
          if (options.machineCodeError !== undefined) {
            throw options.machineCodeError;
          }
          return {
            code: "machine-secret",
            expiresAt:
              Date.now() + (options.machineCodeValidityMs ?? 10 * 60_000),
            serverUrl: "https://example.getbb.app",
          };
        },
      },
      hosts: {
        createJoinCode: async () => {
          options.onJoinCode?.();
          return {
            joinCode: "bbde_join_secret",
            hostId: "host-1",
            expiresAt: Date.now() + (options.joinCodeValidityMs ?? 10 * 60_000),
          };
        },
        get: async () => hosts.connected,
        update: async () => hosts.renamed,
        delete: async () => {
          options.deleteHost?.();
          return { ok: true };
        },
      },
    },
  });
  return host;
}

const loadedHosts: FakePluginHost[] = [];
const CONTROLLER_A = "11111111-1111-4111-8111-111111111111";
const CONTROLLER_B = "22222222-2222-4222-8222-222222222222";

async function seedController(
  host: FakePluginHost,
  controllerId: string,
): Promise<void> {
  await host.bb.storage.kv.set(
    "controller",
    tenkiControllerIdentitySchema.parse({ version: 1, controllerId }),
  );
}

afterEach(async () => {
  await Promise.all(
    loadedHosts.splice(0).map((host) => host.harness.dispose()),
  );
});

describe("Tenki plugin", () => {
  it("pins the production API origin instead of honoring environment redirects", () => {
    expect(
      tenkiClientOptions({
        apiKey: "tk_super_secret",
        maxDurationMs: 120 * 60_000,
        pauseRetentionMs: 24 * 60 * 60_000,
      }),
    ).toEqual({
      authToken: "tk_super_secret",
      baseUrl: "https://api.tenki.cloud",
    });
  });

  it("kills and settles Tenki processes when an operation is aborted", async () => {
    const controlled = controlledProcess();
    const controller = new AbortController();
    const running = superviseTenkiProcess({
      sessionId: "sandbox-1",
      command: "sh",
      args: ["installer.sh"],
      process: controlled.process,
      options: { signal: controller.signal },
    });
    const rejected = expect(running).rejects.toThrow("plugin reload");

    controller.abort(new Error("plugin reload"));

    await rejected;
    expect(controlled.killCount()).toBe(1);
  });

  it("kills and rejects Tenki processes at the command deadline", async () => {
    vi.useFakeTimers();
    try {
      const controlled = controlledProcess();
      const running = superviseTenkiProcess({
        sessionId: "sandbox-1",
        command: "curl",
        args: [],
        process: controlled.process,
        options: { timeoutMs: 1_000 },
      });
      const rejected = expect(running).rejects.toThrow(
        "Tenki command timed out after 1000ms",
      );

      await vi.advanceTimersByTimeAsync(1_000);

      await rejected;
      expect(controlled.killCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not expose an API endpoint setting that could receive the Tenki key", () => {
    expect(Object.keys(TENKI_SETTING_DESCRIPTORS)).toEqual([
      "apiKey",
      "maxDurationMinutes",
      "pauseRetentionMinutes",
    ]);
  });

  it("fails before constructing a Tenki client when the API key is missing", async () => {
    const host = createFakePluginHost({ pluginId: "tenki" });
    loadedHosts.push(host);
    let clientCreations = 0;
    await createTenkiPlugin({
      clientFactory: () => {
        clientCreations += 1;
        return new FakeClient();
      },
    })(host.bb);

    expect(host.harness.needsConfigurationMessages).toEqual([
      "Configure a Tenki API key, then reload the plugin.",
    ]);
    const result = await host.harness.runCli(["create"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Tenki API key is not configured");
    expect(clientCreations).toBe(0);
    expect(host.harness.sdk.callsTo("plugins.callRpc")).toEqual([]);
  });

  it("fails before admitting a Tenki session when Connect is unpaired", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client, paired: false });
    loadedHosts.push(host);
    let clientCreations = 0;
    await createTenkiPlugin({
      clientFactory: () => {
        clientCreations += 1;
        return client;
      },
    })(host.bb);

    const result = await host.harness.runCli(["create"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("BB Connect is not paired");
    expect(clientCreations).toBe(0);
    expect(client.createdOptions).toBeNull();
  });

  it("applies the RPC name contract to CLI create input", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    let clientCreations = 0;
    await createTenkiPlugin({
      clientFactory: () => {
        clientCreations += 1;
        return client;
      },
    })(host.bb);

    const blank = await host.harness.runCli(["create", "--name", "   "]);
    const oversized = await host.harness.runCli([
      "create",
      "--name",
      "x".repeat(101),
    ]);

    expect(blank.exitCode).toBe(1);
    expect(oversized.exitCode).toBe(1);
    expect(clientCreations).toBe(0);
  });

  it("provisions with fixed isolation policy and keeps secrets out of storage", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({
      clientFactory: () => client,
      now: () => 1_700_000_000_000,
    })(host.bb);

    const created = await host.harness.callRpc("create", { name: "demo" });
    expect(created).toMatchObject({
      sandboxId: "sandbox-1",
      hostId: "host-1",
      hostName: "demo",
      hostStatus: "connected",
      state: "RUNNING",
      phase: "ready",
    });
    expect(client.createdOptions).toMatchObject({
      name: "demo",
      allowInbound: false,
      allowOutbound: true,
      sticky: false,
      maxDurationMs: 120 * 60 * 1_000,
      pauseRetentionMs: 24 * 60 * 60 * 1_000,
      cpuCores: 2,
      memoryMb: 4096,
      diskSizeGb: 10,
      tags: ["bb"],
      metadata: { "bb.plugin": "tenki" },
    });
    expect(client.session.execCalls.map((call) => call.command)).toEqual([
      "sh",
      "curl",
      "sh",
    ]);
    const enrollment = client.session.execCalls[2];
    expect(enrollment.options?.env).toEqual({
      BB_DATA_DIR: "/home/tenki/.bb-tenki",
      BB_INSTALL_SKIP_SERVICE: "1",
    });
    expect(client.closeCount).toBe(1);
    expect(client.session.closeCount).toBe(0);

    const stored = await host.bb.storage.kv.get("sandbox:sandbox-1");
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("tk_super_secret");
    expect(serialized).not.toContain("machine-secret");
    expect(serialized).not.toContain("bbde_join_secret");
    expect(tenkiSandboxRecordSchema.parse(stored).phase).toBe("ready");
  });

  it("cleans up Tenki when installer download fails before host creation", async () => {
    const client = new FakeClient();
    client.session.failCommand = "curl";
    let hostDeletes = 0;
    const host = configuredHost({
      client,
      deleteHost: () => {
        hostDeletes += 1;
      },
    });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const result = await host.harness.runCli(["create", "--name", "demo"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("BB installer download failed");
    expect(result.stderr).not.toContain("tk_super_secret");
    expect(result.stderr).not.toContain("machine-secret");
    expect(result.stderr).not.toContain("bbde_join_secret");
    expect(client.session.closeCount).toBe(1);
    expect(hostDeletes).toBe(0);
    expect(await host.bb.storage.kv.list("sandbox:")).toEqual([]);
  });

  it("does not create a BB host when machine-code minting fails", async () => {
    const client = new FakeClient();
    let joinCodes = 0;
    const host = configuredHost({
      client,
      machineCodeError: new Error("machine code unavailable"),
      onJoinCode: () => {
        joinCodes += 1;
      },
    });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const result = await host.harness.runCli(["create", "--name", "demo"]);

    expect(result.exitCode).toBe(1);
    expect(joinCodes).toBe(0);
    expect(client.session.closeCount).toBe(1);
    expect(await host.bb.storage.kv.list("sandbox:")).toEqual([]);
  });

  it("persists and removes the BB host when enrollment codes are too short-lived", async () => {
    const client = new FakeClient();
    let hostDeletes = 0;
    const host = configuredHost({
      client,
      joinCodeValidityMs: 6 * 60_000,
      deleteHost: () => {
        hostDeletes += 1;
      },
    });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const result = await host.harness.runCli(["create", "--name", "demo"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("expire too soon");
    expect(client.session.closeCount).toBe(1);
    expect(hostDeletes).toBe(1);
    expect(await host.bb.storage.kv.list("sandbox:")).toEqual([]);
  });

  it("removes the BB host when persisting its lifecycle link fails", async () => {
    const client = new FakeClient();
    let hostDeletes = 0;
    const host = configuredHost({
      client,
      deleteHost: () => {
        hostDeletes += 1;
      },
    });
    loadedHosts.push(host);
    const originalSet = host.bb.storage.kv.set.bind(host.bb.storage.kv);
    let failedHostLink = false;
    host.bb.storage.kv.set = async (key, value) => {
      const parsed = tenkiSandboxRecordSchema.safeParse(value);
      if (
        !failedHostLink &&
        key === "sandbox:sandbox-1" &&
        parsed.success &&
        parsed.data.hostId === "host-1"
      ) {
        failedHostLink = true;
        throw new Error("host link storage failed");
      }
      await originalSet(key, value);
    };
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const result = await host.harness.runCli(["create", "--name", "demo"]);

    expect(result.exitCode).toBe(1);
    expect(failedHostLink).toBe(true);
    expect(client.session.closeCount).toBe(1);
    expect(hostDeletes).toBe(1);
    expect(await host.bb.storage.kv.list("sandbox:")).toEqual([]);
  });

  it("still terminates an admitted session when the first lifecycle write fails", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    const originalSet = host.bb.storage.kv.set.bind(host.bb.storage.kv);
    let failNextLifecycleSet = true;
    host.bb.storage.kv.set = async (key, value) => {
      if (failNextLifecycleSet && key.startsWith("sandbox:")) {
        failNextLifecycleSet = false;
        throw new Error("local lifecycle storage failed");
      }
      await originalSet(key, value);
    };
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const result = await host.harness.runCli(["create", "--name", "demo"]);
    expect(result.exitCode).toBe(1);
    expect(client.session.closeCount).toBe(1);
    expect(host.harness.sdk.callsTo("hosts.createJoinCode")).toEqual([]);
  });

  it("pauses, resumes the same enrolled host, and makes termination idempotent", async () => {
    const client = new FakeClient();
    let hostDeletes = 0;
    const host = configuredHost({
      client,
      deleteHost: () => {
        hostDeletes += 1;
      },
    });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });

    await expect(
      host.harness.callRpc("pause", { sandboxId: "sandbox-1" }),
    ).resolves.toMatchObject({ sandboxId: "sandbox-1", state: "PAUSED" });
    await expect(
      host.harness.callRpc("resume", { sandboxId: "sandbox-1" }),
    ).resolves.toMatchObject({
      sandboxId: "sandbox-1",
      hostId: "host-1",
      state: "RUNNING",
    });

    const refused = await host.harness.runCli(["terminate", "sandbox-1"]);
    expect(refused.exitCode).toBe(2);
    expect(client.session.closeCount).toBe(0);
    await expect(
      host.harness.callRpc("terminate", { sandboxId: "sandbox-1" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      host.harness.callRpc("terminate", { sandboxId: "sandbox-1" }),
    ).resolves.toEqual({ ok: true });
    expect(client.session.closeCount).toBe(1);
    expect(hostDeletes).toBe(1);
  });

  it("does not remove the BB host until Tenki termination is confirmed", async () => {
    const client = new FakeClient();
    client.session.failCloseOnce = true;
    let hostDeletes = 0;
    const host = configuredHost({
      client,
      deleteHost: () => {
        hostDeletes += 1;
      },
    });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });

    await expect(
      host.harness.callRpc("terminate", { sandboxId: "sandbox-1" }),
    ).rejects.toThrow("Tenki session termination failed");
    expect(hostDeletes).toBe(0);
    expect(
      tenkiSandboxRecordSchema.parse(
        await host.bb.storage.kv.get("sandbox:sandbox-1"),
      ),
    ).toMatchObject({ phase: "cleanup-needed", lastState: "RUNNING" });

    await expect(
      host.harness.callRpc("terminate", { sandboxId: "sandbox-1" }),
    ).resolves.toEqual({ ok: true });
    expect(hostDeletes).toBe(1);
  });

  it("treats an already-removed BB host as completed cleanup", async () => {
    const client = new FakeClient();
    const host = configuredHost({
      client,
      deleteHost: () => {
        const error = new Error("host not found");
        Reflect.set(error, "status", 404);
        throw error;
      },
    });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });

    await expect(
      host.harness.callRpc("terminate", { sandboxId: "sandbox-1" }),
    ).resolves.toEqual({ ok: true });
    expect(
      tenkiSandboxRecordSchema.parse(
        await host.bb.storage.kv.get("sandbox:sandbox-1"),
      ),
    ).toMatchObject({ phase: "terminated", hostId: null });
  });

  it("refuses to resume a cleanup-needed sandbox", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });
    const record = tenkiSandboxRecordSchema.parse(
      await host.bb.storage.kv.get("sandbox:sandbox-1"),
    );
    await host.bb.storage.kv.set("sandbox:sandbox-1", {
      ...record,
      phase: "cleanup-needed",
    });

    await expect(
      host.harness.callRpc("resume", { sandboxId: "sandbox-1" }),
    ).rejects.toThrow("cannot resume while cleanup-needed");
    expect(client.session.resumeCount).toBe(0);
  });

  it("refreshes known lifecycle state from one remote list", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });
    client.session.state = "PAUSED";

    await expect(host.harness.callRpc("list", null)).resolves.toMatchObject([
      {
        sandboxId: "sandbox-1",
        state: "PAUSED",
        phase: "ready",
      },
    ]);
  });

  it("finishes an in-flight create before taking a list snapshot", async () => {
    const client = new FakeClient();
    let releaseReady!: () => void;
    client.session.waitReadyGate = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    let waitReadyStarted!: () => void;
    const waitReady = new Promise<void>((resolve) => {
      waitReadyStarted = resolve;
    });
    client.session.onWaitReady = waitReadyStarted;
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const creating = host.harness.callRpc("create", { name: "demo" });
    await waitReady;
    const listCountBefore = client.listCount;
    const listing = host.harness.callRpc("list", null);
    await Promise.resolve();
    expect(client.listCount).toBe(listCountBefore);
    releaseReady();
    await expect(creating).resolves.toMatchObject({
      sandboxId: "sandbox-1",
      phase: "ready",
    });
    await expect(listing).resolves.toMatchObject([
      {
        sandboxId: "sandbox-1",
        state: "RUNNING",
        phase: "ready",
      },
    ]);
  });

  it("finishes a list snapshot before admitting a concurrent create", async () => {
    const client = new FakeClient();
    client.includeSessionInList = false;
    let releaseList!: () => void;
    client.listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let listStarted!: () => void;
    const listCall = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    client.onList = listStarted;
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const listing = host.harness.callRpc("list", null);
    await listCall;
    const creating = host.harness.callRpc("create", { name: "demo" });
    await Promise.resolve();
    expect(client.createdOptions).toBeNull();
    releaseList();
    await expect(listing).resolves.toEqual([]);
    await expect(creating).resolves.toMatchObject({
      sandboxId: "sandbox-1",
      phase: "ready",
    });
  });

  it("does not let list overwrite a concurrent termination", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });
    let releaseClose!: () => void;
    client.session.closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let closeStarted!: () => void;
    const closeCall = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    client.session.onClose = closeStarted;
    client.session.closeResultState = "TERMINATING";

    const terminating = host.harness.callRpc("terminate", {
      sandboxId: "sandbox-1",
    });
    await closeCall;
    const listCountBefore = client.listCount;
    const listing = host.harness.callRpc("list", null);
    await Promise.resolve();
    expect(client.listCount).toBe(listCountBefore);
    releaseClose();
    await expect(terminating).resolves.toEqual({ ok: true });
    await expect(listing).resolves.toMatchObject([
      {
        sandboxId: "sandbox-1",
        hostId: null,
        state: "TERMINATED",
        phase: "terminated",
      },
    ]);
  });

  it("aborts and drains an in-flight create before plugin reload", async () => {
    const client = new FakeClient();
    client.session.waitReadyGate = new Promise<void>(() => undefined);
    let waitReadyStarted!: () => void;
    const waitReady = new Promise<void>((resolve) => {
      waitReadyStarted = resolve;
    });
    client.session.onWaitReady = waitReadyStarted;
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    const creating = host.harness.callRpc("create", { name: "demo" });
    await waitReady;
    const reloading = host.harness.reload(
      createTenkiPlugin({ clientFactory: () => client }),
    );

    await expect(creating).rejects.toThrow("Tenki plugin is reloading");
    loadedHosts.push(await reloading);
    expect(client.closeCount).toBe(1);
    expect(client.session.closeCount).toBe(1);
  });

  it("drains an in-flight termination before plugin reload completes", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });
    let releaseClose!: () => void;
    client.session.closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let closeStarted!: () => void;
    const closeCall = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    client.session.onClose = closeStarted;

    const terminating = host.harness.callRpc("terminate", {
      sandboxId: "sandbox-1",
    });
    await closeCall;
    let reloaded = false;
    const reloading = host.harness
      .reload(createTenkiPlugin({ clientFactory: () => client }))
      .then((replacement) => {
        reloaded = true;
        loadedHosts.push(replacement);
      });
    await Promise.resolve();
    expect(reloaded).toBe(false);
    releaseClose();

    await expect(terminating).resolves.toEqual({ ok: true });
    await reloading;
    expect(reloaded).toBe(true);
    expect(client.closeCount).toBe(2);
  });

  it("turns an abandoned provisioning record into explicit cleanup work", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });
    const record = tenkiSandboxRecordSchema.parse(
      await host.bb.storage.kv.get("sandbox:sandbox-1"),
    );
    await host.bb.storage.kv.set("sandbox:sandbox-1", {
      ...record,
      hostId: null,
      hostName: null,
      phase: "provisioning",
      lastState: "CREATING",
    });

    await expect(host.harness.callRpc("list", null)).resolves.toMatchObject([
      {
        sandboxId: "sandbox-1",
        state: "RUNNING",
        phase: "cleanup-needed",
        lastError: expect.stringContaining("lost its active operation"),
      },
    ]);
  });

  it("marks a known sandbox missing remotely as cleanup-needed", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.harness.callRpc("create", { name: "demo" });
    client.includeSessionInList = false;

    await expect(host.harness.callRpc("list", null)).resolves.toMatchObject([
      {
        sandboxId: "sandbox-1",
        state: "TERMINATED",
        phase: "cleanup-needed",
        lastError: expect.stringContaining("no longer reports"),
      },
    ]);
  });

  it("recovers only tagged sessions owned by this BB controller", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await seedController(host, CONTROLLER_A);
    client.session.metadata["bb.controllerId"] = CONTROLLER_A;
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    await expect(host.harness.callRpc("list", null)).resolves.toMatchObject([
      {
        sandboxId: "sandbox-1",
        phase: "cleanup-needed",
        lastError: expect.stringContaining("Recovered"),
      },
    ]);
  });

  it("does not adopt a session owned by another BB controller", async () => {
    const foreignSession = new FakeSession();
    foreignSession.metadata["bb.controllerId"] = CONTROLLER_A;
    const client = new FakeClient(foreignSession);
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await seedController(host, CONTROLLER_B);
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);

    await expect(host.harness.callRpc("list", null)).resolves.toEqual([]);
    await expect(
      host.harness.callRpc("terminate", { sandboxId: foreignSession.id }),
    ).rejects.toThrow("is not managed by this BB");
    expect(await host.bb.storage.kv.list("sandbox:")).toEqual([]);
    expect(client.session.closeCount).toBe(0);
  });

  it("quarantines malformed records without blocking remote recovery", async () => {
    const client = new FakeClient();
    const host = configuredHost({ client });
    loadedHosts.push(host);
    await seedController(host, CONTROLLER_A);
    client.session.metadata["bb.controllerId"] = CONTROLLER_A;
    await createTenkiPlugin({ clientFactory: () => client })(host.bb);
    await host.bb.storage.kv.set("sandbox:broken", {
      version: 1,
      sandboxId: "broken",
    });

    await expect(host.harness.callRpc("list", null)).resolves.toMatchObject([
      { sandboxId: "sandbox-1", phase: "cleanup-needed" },
    ]);
    expect(await host.bb.storage.kv.get("sandbox:broken")).toBeUndefined();
    expect(await host.bb.storage.kv.get("quarantine:broken")).toMatchObject({
      originalKey: "sandbox:broken",
    });
  });
});
