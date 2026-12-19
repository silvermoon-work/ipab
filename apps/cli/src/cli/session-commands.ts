import { HostError } from "../host-error.js";
import type { CliCommandContext } from "./context.js";

export function runSessionCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  if (
    ctx.parsed.path.startsWith("session ") ||
    ctx.parsed.path === "open" ||
    ctx.parsed.path === "exec"
  ) {
    return Promise.reject(
      new HostError(
        `Command "${ctx.parsed.path}" is being migrated to the 0.3.0 L1 host shell (Steps 4-5).`,
        1,
        "MIGRATION_IN_PROGRESS",
      ),
    );
  }
  return Promise.resolve(undefined);
}
