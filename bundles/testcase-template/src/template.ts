import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";

export async function stageTemplate(
  source: string,
  typeFile: string,
  output: string,
): Promise<void> {
  await mkdir(output, { recursive: true });
  await cp(source, output, { recursive: true });
  await cp(typeFile, join(output, ".bundle-type.yaml"));
}
