import { accountIdentity } from "./identity.js";
import { kuboBinary, KUBO_VERSION } from "./kubo.js";
import { keyId } from "@ipab/bundle/pointer/crypto";
import { prepareStateStorage } from "./state-storage.js";

export async function setupDevice(stateDir: string, env: NodeJS.ProcessEnv) {
  prepareStateStorage(stateDir, env);
  const binary = await kuboBinary(stateDir);
  const identity = await accountIdentity(env, true);
  return {
    kuboVersion: KUBO_VERSION,
    binary,
    publicKey: identity.publicKey,
    fingerprint: await keyId(identity.publicKey),
  };
}
