import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function makeBundle(
  root: string,
  title: string,
  files: Record<string, string | Uint8Array> = {},
  manifest = "",
): Promise<string> {
  for (const [path, content] of Object.entries({
    ".bundle.yaml": `title: ${JSON.stringify(title)}\nentry: README.md\ntype: .bundle-type.yaml\n${manifest}`,
    ".bundle-type.yaml": "contentType: text/markdown\n",
    "README.md": `${title}\n`,
    ...files,
  })) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}
