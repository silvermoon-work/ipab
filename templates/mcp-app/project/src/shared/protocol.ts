import { z } from "zod";

export const MCP_APP_VIEW_URI = "ui://mcp-app/index.html" as const;

export const greetInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
  })
  .strict();

export const statusResultSchema = z
  .object({
    greeting: z.string(),
    count: z.number().int().nonnegative(),
  })
  .strict();

export type GreetInput = z.infer<typeof greetInputSchema>;
export type StatusResult = z.infer<typeof statusResultSchema>;
