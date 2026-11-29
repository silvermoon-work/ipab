import { accountIdentity } from "./identity.js";
import { kuboBinary, KUBO_VERSION } from "./kubo.js";
import { keyId } from "@ipab/bundle/pointer/crypto";
import { prepareStateStorage } from "./state-storage.js";
import { setupFailure, type InstallOptions } from "./kubo-install.js";

export async function setupDevice(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: InstallOptions = {},
) {
  prepareStateStorage(stateDir, env);
  const binary = await kuboBinary(stateDir, options);
  try {
    const identity = await accountIdentity(env, true);
    return {
      kuboVersion: KUBO_VERSION,
      binary,
      publicKey: identity.publicKey,
      fingerprint: await keyId(identity.publicKey),
    };
  } catch (cause) {
    throw setupFailure(
      "identity preparation",
      "protected account identity",
      cause,
    );
  }
}
