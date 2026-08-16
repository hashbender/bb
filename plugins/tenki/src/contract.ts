import { z } from "zod";
import { defineRpcContract } from "@get-bb/plugin-sdk";

export const tenkiSessionStateSchema = z.enum([
  "UNSPECIFIED",
  "CREATING",
  "RUNNING",
  "PAUSED",
  "USER_SHUTDOWN",
  "PAUSING",
  "RESUMING",
  "TERMINATING",
  "TERMINATED",
]);

export const tenkiLifecyclePhaseSchema = z.enum([
  "provisioning",
  "ready",
  "cleanup-needed",
  "resuming",
  "terminated",
]);

export const tenkiSandboxViewSchema = z
  .object({
    sandboxId: z.string().min(1),
    name: z.string().min(1),
    hostId: z.string().min(1).nullable(),
    hostName: z.string().min(1).nullable(),
    hostStatus: z.enum(["connected", "disconnected"]).nullable(),
    state: tenkiSessionStateSchema,
    phase: tenkiLifecyclePhaseSchema,
    cpuCores: z.number().int().positive(),
    memoryMb: z.number().int().positive(),
    diskSizeGb: z.number().int().positive(),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
    lastError: z.string().nullable(),
  })
  .strict();

export type TenkiSandboxView = z.infer<typeof tenkiSandboxViewSchema>;

export const tenkiCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const tenkiSandboxInputSchema = z
  .object({
    sandboxId: z.string().trim().min(1),
  })
  .strict();

export const tenkiRpcContract = defineRpcContract({
  create: { input: tenkiCreateInputSchema, output: tenkiSandboxViewSchema },
  list: { input: z.null(), output: z.array(tenkiSandboxViewSchema) },
  status: { input: tenkiSandboxInputSchema, output: tenkiSandboxViewSchema },
  pause: { input: tenkiSandboxInputSchema, output: tenkiSandboxViewSchema },
  resume: { input: tenkiSandboxInputSchema, output: tenkiSandboxViewSchema },
  terminate: {
    input: tenkiSandboxInputSchema,
    output: z.object({ ok: z.literal(true) }).strict(),
  },
});
