import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { createTenkiClient, type TenkiClientFactory } from "./src/client.js";
import { registerTenkiCli } from "./src/cli.js";
import { tenkiRpcContract } from "./src/contract.js";
import { sanitizedErrorMessage, TenkiService } from "./src/service.js";
import { registerTenkiSettings } from "./src/settings.js";
import { TenkiSandboxStore } from "./src/storage.js";

export interface TenkiPluginDependencies {
  clientFactory?: TenkiClientFactory;
  now?: () => number;
}

export function createTenkiPlugin(dependencies: TenkiPluginDependencies = {}) {
  return async function tenkiPlugin(bb: BbPluginApi): Promise<void> {
    const settings = registerTenkiSettings(bb);
    if (!(await settings.isConfigured())) {
      bb.status.needsConfiguration(
        "Configure a Tenki API key, then reload the plugin.",
      );
    }
    const service = new TenkiService({
      bb,
      clientFactory: dependencies.clientFactory ?? createTenkiClient,
      pluginId: bb.pluginId,
      settings,
      store: new TenkiSandboxStore(bb.storage.kv),
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    });
    bb.onDispose(() => service.dispose());
    const safely = async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        throw new Error(sanitizedErrorMessage(error));
      }
    };
    const handlers: PluginRpcHandlers<typeof tenkiRpcContract> = {
      create: (input) => safely(() => service.create(input)),
      list: () => safely(() => service.list()),
      status: (input) => safely(() => service.status(input.sandboxId)),
      pause: (input) => safely(() => service.pause(input.sandboxId)),
      resume: (input) => safely(() => service.resume(input.sandboxId)),
      terminate: (input) => safely(() => service.terminate(input.sandboxId)),
    };
    bb.rpc.register(tenkiRpcContract, handlers);
    registerTenkiCli(bb, service);
  };
}

export default createTenkiPlugin();
