import { HostFailureError } from "@ipab/host-client";
import { CID } from "multiformats/cid";

export function fail(
  code: HostFailureError["code"],
  message: string,
  httpStatus: number,
): never {
  throw new HostFailureError({ code, message, httpStatus, detail: null });
}

export function temporaryCid(value: unknown): string {
  if (typeof value === "string") {
    try {
      const cid = CID.parse(value);
      if (
        cid.version === 1 &&
        cid.toString() === value &&
        (cid.code === 0x55 || cid.code === 0x70) &&
        cid.multihash.code === 0x12 &&
        cid.multihash.size === 32
      ) {
        return value;
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
  }
  return fail("protocol.invalidRequest", "Expected a canonical CID.", 400);
}

export function leaseTime(value: string | null): number {
  if (
    value === null ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    fail(
      "temporaryRoot.protectionUnavailable",
      "Invalid kernel lease time.",
      503,
    );
  }
  return Date.parse(value);
}
