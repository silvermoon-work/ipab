import { accountIdentity } from "./identity.js";
import { kuboBinary, KUBO_VERSION } from "./kubo.js";
import { keyId } from "@ipab/bundle/pointer/crypto";
import { prepareStateStorage } from "./state-storage.js";
import { setupFailure, type InstallOptions } from "./kubo-install.js";
import { requireAccountOnlyMany } from "@ipab/bundle/pointer/protected-files";
import { dirname, join } from "node:path";

export async function setupDevice(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: InstallOptions = {},
) {
  options.signal?.throwIfAborted();
  prepareStateStorage(stateDir, env);
  const binary = await kuboBinary(stateDir, options);
  let phase = "installation permission verification";
  let source = "protected local installation";
  try {
    options.signal?.throwIfAborted();
    await requireAccountOnlyMany([
      dirname(binary),
      binary,
      join(dirname(binary), "installation.json"),
    ]);
    phase = "identity preparation";
    source = "protected account identity";
    options.diagnostic?.(
      "Checking the protected HOME account identity; an existing identity will be reused, and a new one created only if absent...",
    );
    const identity = await accountIdentity(env, true, true);
    options.signal?.throwIfAborted();
    return {
      kuboVersion: KUBO_VERSION,
      binary,
      publicKey: identity.publicKey,
      fingerprint: await keyId(identity.publicKey),
    };
  } catch (cause) {
    options.signal?.throwIfAborted();
    throw setupFailure(phase, source, cause);
  }
}
