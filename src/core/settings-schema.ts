import { z } from 'zod';

/** What `wisdom.yaml` may hold. In a file of its own because checking it loads zod: settings.ts
 * loads this only when there is a file to check. */
const harnessKeys = <T extends z.ZodTypeAny>(value: T) => z.object({ claude: value.optional(), codex: value.optional(), pi: value.optional() }).strict().optional();

export const settingsSchema = z.object({
  version: z.literal(1).default(1),
  harnesses: harnessKeys(z.boolean()),
  paths: harnessKeys(z.string().min(1)),
  skill: z.boolean().optional(),
  // Before 0.7.0 it gave sessions handoff and clone start an MCP tool. Read and ignored, so an
  // older file still reads; doctor says it does nothing now.
  mcp: z.boolean().optional(),
  recording: z.object({
    idleMinutes: z.number().int().min(1).max(1440).optional(),
    maxFileMB: z.number().int().min(1).max(16).optional(),
    // As .wisdomignore takes them: a file or folder from the project's top, no globs.
    ignore: z.array(z.string().transform(value => value.trim().replaceAll('\\', '/').replace(/\/$/, ''))
      .refine(value => value && !value.includes('*') && !value.startsWith('/') && !value.split('/').includes('..'),
        'a path from the project\'s top, such as secrets/ or data/big.csv, with no * or ..')).optional(),
    skipFolders: z.array(z.string().regex(/^(?!\.\.?$)[^\\/*]+$/, 'a folder name such as target or vendor, with no slash')).optional(),
  }).strict().optional(),
  daemon: z.object({
    port: z.number().int().min(1024).max(65534).optional(),
    dashboard: z.boolean().optional(),
  }).strict().optional(),
  guides: z.object({
    useModel: z.boolean().optional(),
    // The name `useModel` had before 0.6.2, still read.
    on: z.boolean().optional(),
    // Passed to `claude --model` as one argument, never through a shell.
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/, 'a model name such as claude-haiku-5-5').optional(),
    timeoutSeconds: z.number().int().min(30).max(300).optional(),
    turns: z.number().int().min(5).max(60).optional(),
    extra: z.string().max(2000).optional(),
  }).strict().optional(),
  share: z.object({
    secrets: z.enum(['ask', 'redact', 'keep']).optional(),
  }).strict().optional(),
  prices: z.record(z.string(), z.object({ input: z.number().nonnegative(), cached: z.number().nonnegative(), output: z.number().nonnegative() }).strict()).optional(),
  handoff: z.object({
    longSessionTokens: z.number().int().min(10_000).optional(),
    extra: z.string().max(2000).optional(),
  }).strict().optional(),
  // Who may confirm a delete (policy 3.7). Wisdom cannot tell a person from an agent, so it is
  // the person's choice here, never a guess per call.
  agents: z.enum(['manual', 'trusted']).optional(),
}).strict();

export type Settings = z.infer<typeof settingsSchema>;
