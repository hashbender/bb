import {
  TenkiSandbox,
  SessionExpiredError,
  SessionNotFoundError,
  SessionTerminatedError,
  TemplateRuntimeFailedError,
  WaitReadyFailedError,
  type CreateOptions,
  type ClientOptions,
  type ExecOptions,
  type ExecResult,
  type ProcessRunHandle,
  type Session,
  type SessionState,
} from "@tenkicloud/sandbox";
import type { TenkiConfiguration } from "./settings.js";

type TenkiSessionPrimitives = Pick<
  Session,
  | "id"
  | "name"
  | "state"
  | "cpuCores"
  | "memoryMb"
  | "diskSizeGb"
  | "metadata"
  | "refresh"
  | "waitReady"
  | "pause"
  | "resume"
  | "waitResumed"
  | "closeIfOpen"
>;

export interface TenkiManagedSession extends TenkiSessionPrimitives {
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
}

export interface TenkiClient {
  create(options: CreateOptions): Promise<TenkiManagedSession>;
  get(sessionId: string): Promise<TenkiManagedSession>;
  list(options?: { tags?: string[] }): Promise<TenkiManagedSession[]>;
  close(): void;
}

export type { CreateOptions, ExecOptions, ExecResult, SessionState };

const TENKI_API_BASE_URL = "https://api.tenki.cloud";

export type TenkiClientFactory = (
  configuration: TenkiConfiguration,
) => TenkiClient;

export function tenkiClientOptions(
  configuration: TenkiConfiguration,
): ClientOptions {
  return {
    authToken: configuration.apiKey,
    baseUrl: TENKI_API_BASE_URL,
  };
}

async function collectProcessOutput(
  readable: ReadableStream<Uint8Array>,
  isStderr: boolean,
  outputs: ExecResult["outputs"],
  onOutput: ExecOptions["onOutput"],
): Promise<void> {
  const reader = readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const output = { data: value, isStderr, isFinal: false };
    outputs.push(output);
    onOutput?.(output);
  }
}

export async function superviseTenkiProcess(input: {
  sessionId: string;
  command: string;
  args: string[];
  process: ProcessRunHandle;
  options?: ExecOptions;
}): Promise<ExecResult> {
  const { sessionId, command, args, process, options } = input;
  void process.stdin.close().catch(() => undefined);
  const outputs: ExecResult["outputs"] = [];
  let timedOut = false;
  const kill = () => {
    void process.kill().catch(() => undefined);
  };
  const onAbort = () => kill();
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    timer.unref?.();
  }
  try {
    const [result] = await Promise.all([
      Promise.resolve(process),
      collectProcessOutput(process.stdout, false, outputs, options?.onOutput),
      collectProcessOutput(process.stderr, true, outputs, options?.onOutput),
    ]);
    options?.signal?.throwIfAborted();
    if (timedOut) {
      throw new Error(
        `Tenki command timed out after ${String(options?.timeoutMs)}ms`,
      );
    }
    return {
      sessionId,
      command,
      args,
      status:
        result.exitCode === 0 && result.signal === undefined
          ? "SUCCEEDED"
          : "FAILED",
      exitCode: result.exitCode,
      durationMs: result.durationMs ?? 0,
      outputs,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

class TenkiSessionAdapter implements TenkiManagedSession {
  private readonly activeProcesses = new Set<ProcessRunHandle>();

  constructor(private readonly session: Session) {}

  get id(): string {
    return this.session.id;
  }

  get name(): string {
    return this.session.name;
  }

  get state(): SessionState {
    return this.session.state;
  }

  get cpuCores(): number {
    return this.session.cpuCores;
  }

  get memoryMb(): number {
    return this.session.memoryMb;
  }

  get diskSizeGb(): number {
    return this.session.diskSizeGb;
  }

  get metadata(): Record<string, string> {
    return this.session.metadata;
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    options?.signal?.throwIfAborted();
    const args = options?.args ?? [];
    const process = this.session.run([command, ...args], {
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options?.env === undefined ? {} : { env: options.env }),
    });
    this.activeProcesses.add(process);
    try {
      return await superviseTenkiProcess({
        sessionId: this.id,
        command,
        args,
        process,
        ...(options === undefined ? {} : { options }),
      });
    } finally {
      this.activeProcesses.delete(process);
    }
  }

  refresh(): Promise<void> {
    return this.session.refresh();
  }

  waitReady(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    return this.session.waitReady(timeoutMs, signal);
  }

  pause(): Promise<void> {
    return this.session.pause();
  }

  resume(): Promise<void> {
    return this.session.resume();
  }

  waitResumed(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    return this.session.waitResumed(timeoutMs, signal);
  }

  closeIfOpen(): Promise<void> {
    return this.session.closeIfOpen();
  }

  cancelActiveProcesses(): void {
    for (const process of this.activeProcesses) {
      void process.kill().catch(() => undefined);
    }
  }
}

class TenkiSdkClient implements TenkiClient {
  private readonly client: TenkiSandbox;
  private readonly sessions = new Set<TenkiSessionAdapter>();

  constructor(configuration: TenkiConfiguration) {
    this.client = new TenkiSandbox(tenkiClientOptions(configuration));
  }

  async create(options: CreateOptions): Promise<TenkiManagedSession> {
    return this.wrap(await this.client.create(options));
  }

  async get(sessionId: string): Promise<TenkiManagedSession> {
    return this.wrap(await this.client.get(sessionId));
  }

  async list(options?: { tags?: string[] }): Promise<TenkiManagedSession[]> {
    return (await this.client.list(options)).map((session) =>
      this.wrap(session),
    );
  }

  close(): void {
    for (const session of this.sessions) session.cancelActiveProcesses();
    this.sessions.clear();
    this.client.close();
  }

  private wrap(session: Session): TenkiSessionAdapter {
    const adapter = new TenkiSessionAdapter(session);
    this.sessions.add(adapter);
    return adapter;
  }
}

export const createTenkiClient: TenkiClientFactory = (configuration) =>
  new TenkiSdkClient(configuration);

export function sessionFromCreateError(
  error: unknown,
): TenkiManagedSession | null {
  if (
    error instanceof WaitReadyFailedError ||
    error instanceof TemplateRuntimeFailedError
  ) {
    return new TenkiSessionAdapter(error.session);
  }
  return null;
}

export function isMissingSessionError(error: unknown): boolean {
  return (
    error instanceof SessionNotFoundError ||
    error instanceof SessionExpiredError ||
    error instanceof SessionTerminatedError
  );
}
