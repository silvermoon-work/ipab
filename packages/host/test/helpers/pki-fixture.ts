import { createTestAuthorityFixture as createAuthority } from "../../../../test-support/gateway-pki.js";

export { createTestLeafIdentity } from "../../../../test-support/gateway-pki.js";
export type { TestLeafIdentity } from "../../../../test-support/gateway-pki.js";

export function createTestAuthorityFixture() {
  return createAuthority("raw");
}
