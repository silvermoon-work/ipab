import { syntax } from "@ipab/host-client";

export async function readSecretStream(
  input: AsyncIterable<string>,
): Promise<string> {
  let text = "";
  for await (const chunk of input) {
    if (Buffer.byteLength(text) + Buffer.byteLength(chunk) > 64)
      syntax("API key input exceeds 64 bytes.");
    text += chunk;
  }
  return text.trim();
}
