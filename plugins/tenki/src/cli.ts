import type { BbPluginApi, PluginCliResult } from "@get-bb/plugin-sdk";
import type { TenkiSandboxView } from "./contract.js";
import { tenkiCreateInputSchema, tenkiSandboxInputSchema } from "./contract.js";
import type { TenkiService } from "./service.js";
import { sanitizedErrorMessage } from "./service.js";

interface ParsedArguments {
  json: boolean;
  name: string | undefined;
  yes: boolean;
  positional: string[];
}

function helpText(): string {
  return [
    "Provision Tenki Cloud sandboxes as isolated BB machines.",
    "",
    "  bb tenki create [--name <name>] [--json]",
    "  bb tenki list [--json]",
    "  bb tenki status <sandbox-id> [--json]",
    "  bb tenki pause <sandbox-id> [--json]",
    "  bb tenki resume <sandbox-id> [--json]",
    "  bb tenki terminate <sandbox-id> --yes [--json]",
    "",
    "After create, target the returned machine with ordinary `bb project` and `bb thread` commands.",
  ].join("\n");
}

function parseArguments(argv: string[]): ParsedArguments {
  const parsed: ParsedArguments = {
    json: false,
    name: undefined,
    yes: false,
    positional: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") {
      parsed.json = true;
      continue;
    }
    if (argument === "--yes") {
      parsed.yes = true;
      continue;
    }
    if (argument === "--name") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--name requires a value");
      }
      parsed.name = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--")) {
      throw new Error(`Unknown flag ${argument}`);
    }
    parsed.positional.push(argument);
  }
  return parsed;
}

function jsonResult(value: unknown): PluginCliResult {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n` };
}

function sandboxLine(view: TenkiSandboxView): string {
  const host =
    view.hostId === null
      ? "no BB host"
      : `${view.hostName ?? view.hostId} (${view.hostStatus ?? "unknown"})`;
  return `${view.sandboxId}\t${view.state}\t${host}\t${view.name}`;
}

function requireSandboxId(parsed: ParsedArguments, command: string): string {
  const [sandboxId, ...extra] = parsed.positional;
  if (sandboxId === undefined || extra.length > 0) {
    throw new Error(`Usage: bb tenki ${command} <sandbox-id> [--json]`);
  }
  return tenkiSandboxInputSchema.parse({ sandboxId }).sandboxId;
}

export function registerTenkiCli(
  bb: Pick<BbPluginApi, "cli">,
  service: TenkiService,
): void {
  bb.cli.register({
    name: "tenki",
    summary: "Provision and manage Tenki Cloud sandboxes as BB machines",
    commands: [
      {
        name: "create",
        summary: "Provision a Tenki sandbox and enroll its BB machine",
        usage: "bb tenki create [--name <name>] [--json]",
      },
      {
        name: "list",
        summary: "List Tenki sandboxes managed by this BB",
        usage: "bb tenki list [--json]",
      },
      {
        name: "status",
        summary: "Show one managed Tenki sandbox",
        usage: "bb tenki status <sandbox-id> [--json]",
      },
      {
        name: "pause",
        summary: "Pause a managed Tenki sandbox",
        usage: "bb tenki pause <sandbox-id> [--json]",
      },
      {
        name: "resume",
        summary: "Resume a managed Tenki sandbox and wait for BB",
        usage: "bb tenki resume <sandbox-id> [--json]",
      },
      {
        name: "terminate",
        summary: "Terminate a Tenki sandbox and remove its BB machine",
        usage: "bb tenki terminate <sandbox-id> --yes [--json]",
      },
    ],
    async run(argv, context) {
      try {
        const [command, ...rest] = argv;
        if (
          command === undefined ||
          command === "help" ||
          command === "--help"
        ) {
          return { exitCode: 0, stdout: `${helpText()}\n` };
        }
        const parsed = parseArguments(rest);
        if (command === "create") {
          if (parsed.positional.length > 0 || parsed.yes) {
            throw new Error("Usage: bb tenki create [--name <name>] [--json]");
          }
          const input = tenkiCreateInputSchema.parse(
            parsed.name === undefined ? {} : { name: parsed.name },
          );
          const view = await service.create(input, context.signal);
          return parsed.json
            ? jsonResult(view)
            : {
                exitCode: 0,
                stdout:
                  `Created Tenki sandbox ${view.sandboxId} as BB machine ` +
                  `${view.hostName ?? view.hostId ?? "unknown"} (${view.hostId ?? "unknown"}).\n`,
              };
        }
        if (command === "list") {
          if (
            parsed.positional.length > 0 ||
            parsed.name !== undefined ||
            parsed.yes
          ) {
            throw new Error("Usage: bb tenki list [--json]");
          }
          const views = await service.list();
          if (parsed.json) return jsonResult({ sandboxes: views });
          return {
            exitCode: 0,
            stdout:
              views.length === 0
                ? "No Tenki sandboxes are managed by this BB.\n"
                : `${views.map(sandboxLine).join("\n")}\n`,
          };
        }
        if (parsed.name !== undefined) {
          throw new Error(`--name is only valid with bb tenki create`);
        }
        const sandboxId = requireSandboxId(parsed, command);
        if (command === "status") {
          if (parsed.yes) throw new Error("--yes is only valid with terminate");
          const view = await service.status(sandboxId);
          return parsed.json
            ? jsonResult(view)
            : { exitCode: 0, stdout: `${sandboxLine(view)}\n` };
        }
        if (command === "pause") {
          if (parsed.yes) throw new Error("--yes is only valid with terminate");
          const view = await service.pause(sandboxId, context.signal);
          return parsed.json
            ? jsonResult(view)
            : { exitCode: 0, stdout: `Paused Tenki sandbox ${sandboxId}.\n` };
        }
        if (command === "resume") {
          if (parsed.yes) throw new Error("--yes is only valid with terminate");
          const view = await service.resume(sandboxId, context.signal);
          return parsed.json
            ? jsonResult(view)
            : {
                exitCode: 0,
                stdout: `Resumed Tenki sandbox ${sandboxId}; BB machine ${view.hostName ?? view.hostId ?? "unknown"} is connected.\n`,
              };
        }
        if (command === "terminate") {
          if (!parsed.yes) {
            return {
              exitCode: 2,
              stderr: `Refusing to terminate ${sandboxId} without --yes.\n`,
            };
          }
          const result = await service.terminate(sandboxId);
          return parsed.json
            ? jsonResult(result)
            : {
                exitCode: 0,
                stdout: `Terminated Tenki sandbox ${sandboxId} and removed its BB machine.\n`,
              };
        }
        return { exitCode: 2, stderr: `${helpText()}\n` };
      } catch (error) {
        return {
          exitCode: 1,
          stderr: `${sanitizedErrorMessage(error)}\n`,
        };
      }
    },
  });
}
