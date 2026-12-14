import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAppContext,
  hasAppContext,
  hasOpenExtension,
  hasRawBlockExtension,
  hasShutdownNegotiation,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  registerShutdownHandler,
  requireOpenExtension,
  requireRawBlockExtension,
  type IpabAppContext,
  type IpabOpenSessionExtension,
  type IpabRawBlockExtension,
  type IpabShutdownNegotiationExtension,
  type ShutdownRequestHandler,
} from "../src/index.js";

const originalIpab = globalThis.ipab;

function createMockV1Context(
  overrides: Partial<IpabAppContext> & Record<string, unknown> = {},
): IpabAppContext {
  return {
    abiVersion: 1,
    appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    capabilities: new Set(["vfs", "output", "channels"]),
    get: vi.fn(),
    put: vi.fn(),
    openChannel: vi.fn(),
    ...overrides,
  };
}

function setGlobalIpab(value: unknown): void {
  (globalThis as { ipab: unknown }).ipab = value;
}

afterEach(() => {
  setGlobalIpab(originalIpab);
  vi.restoreAllMocks();
});

describe(
  "TC-02: hasAppContext, getAppContext, and extension guards",
  { tags: ["unit"] },
  () => {
    it("returns false and throws ABI_UNSUPPORTED when globalThis.ipab is missing or invalid", () => {
      for (const invalid of [
        undefined,
        null,
        "not-an-object",
        42,
        {},
        { abiVersion: 1, appCid: "" },
        {
          abiVersion: -1,
          appCid: "bafy123",
          capabilities: new Set(),
          get: vi.fn(),
          put: vi.fn(),
          openChannel: vi.fn(),
        },
        {
          abiVersion: 1,
          appCid: "bafy123",
          capabilities: null,
          get: vi.fn(),
          put: vi.fn(),
          openChannel: vi.fn(),
        },
      ]) {
        setGlobalIpab(invalid);
        expect(hasAppContext()).toBe(false);
        expect(() => getAppContext()).toThrowError(IpabAbiError);
        try {
          getAppContext();
        } catch (err) {
          expect(err).toBeInstanceOf(IpabAbiError);
          expect((err as IpabAbiError).code).toBe("ABI_UNSUPPORTED");
        }
      }
    });

    it("validates minAbiVersion option", () => {
      setGlobalIpab(createMockV1Context());
      for (const badMin of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => getAppContext({ minAbiVersion: badMin })).toThrowError(
          IpabAbiError,
        );
        try {
          getAppContext({ minAbiVersion: badMin });
        } catch (err) {
          expect((err as IpabAbiError).code).toBe("OPERATION_FAILED");
        }
      }
    });

    it("returns valid v1 context and enforces minAbiVersion", () => {
      const ctx = createMockV1Context();
      setGlobalIpab(ctx);

      expect(hasAppContext()).toBe(true);
      expect(getAppContext()).toBe(ctx);
      expect(getAppContext({ minAbiVersion: 0 })).toBe(ctx);
      expect(getAppContext({ minAbiVersion: 1 })).toBe(ctx);

      try {
        getAppContext({ minAbiVersion: 2 });
        expect.unreachable("Expected ABI_UNSUPPORTED");
      } catch (err) {
        expect(err).toBeInstanceOf(IpabAbiError);
        expect((err as IpabAbiError).code).toBe("ABI_UNSUPPORTED");
      }
    });

    it("rejects abiVersion higher than supported without writing to stdout", () => {
      const writeSpy = vi.spyOn(process.stdout, "write");
      setGlobalIpab(createMockV1Context({ abiVersion: 2 }));

      expect(hasAppContext()).toBe(true);
      try {
        getAppContext();
        expect.unreachable("Expected ABI_UNSUPPORTED");
      } catch (err) {
        expect(err).toBeInstanceOf(IpabAbiError);
        expect((err as IpabAbiError).code).toBe("ABI_UNSUPPORTED");
      }
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it("guards Open and RawBlock extensions based on both capability and method presence", () => {
      const baseCtx = createMockV1Context();
      expect(hasOpenExtension(baseCtx)).toBe(false);
      expect(hasRawBlockExtension(baseCtx)).toBe(false);

      expect(() => requireOpenExtension(baseCtx)).toThrowError(IpabAbiError);
      expect(() => requireRawBlockExtension(baseCtx)).toThrowError(
        IpabAbiError,
      );
      try {
        requireOpenExtension(baseCtx);
      } catch (err) {
        expect((err as IpabAbiError).code).toBe("ABI_UNSUPPORTED");
      }
      try {
        requireRawBlockExtension(baseCtx);
      } catch (err) {
        expect((err as IpabAbiError).code).toBe("ABI_UNSUPPORTED");
      }

      // Capability set without methods must still fail
      const capOnlyCtx = createMockV1Context({
        capabilities: new Set(["vfs", "output", "open-session", "raw-block"]),
      });
      expect(hasOpenExtension(capOnlyCtx)).toBe(false);
      expect(hasRawBlockExtension(capOnlyCtx)).toBe(false);

      // Full extensions present
      const openExt: IpabOpenSessionExtension = {
        beginOpenSession: vi.fn(),
        cancelOpenSession: vi.fn(),
        deriveBundle: vi.fn(),
        submitBundleResult: vi.fn(),
        reportOpenSession: vi.fn(),
      };
      const rawExt: IpabRawBlockExtension = {
        readBlock: vi.fn(),
      };
      const fullCtx = createMockV1Context({
        capabilities: new Set(["vfs", "output", "open-session", "raw-block"]),
        ...openExt,
        ...rawExt,
      });

      expect(hasOpenExtension(fullCtx)).toBe(true);
      expect(requireOpenExtension(fullCtx)).toBe(fullCtx);
      expect(hasRawBlockExtension(fullCtx)).toBe(true);
      expect(requireRawBlockExtension(fullCtx)).toBe(fullCtx);
    });

    it("guards shutdown-negotiation extension and wraps dispose idempotently", () => {
      const handler: ShutdownRequestHandler = () => ({ accepted: true });

      const innerDispose = vi.fn();
      const onShutdownRequest = vi.fn().mockReturnValue(innerDispose);
      const shutdownExt: IpabShutdownNegotiationExtension = {
        onShutdownRequest,
      };
      const supportedCtx = createMockV1Context({
        capabilities: new Set([
          "vfs",
          "output",
          "channels",
          IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
        ]),
        ...shutdownExt,
      });

      expect(hasShutdownNegotiation(supportedCtx)).toBe(true);
      const dispose = registerShutdownHandler(supportedCtx, handler);
      expect(onShutdownRequest).toHaveBeenCalledTimes(1);
      expect(onShutdownRequest).toHaveBeenCalledWith(handler);

      dispose();
      dispose();
      expect(innerDispose).toHaveBeenCalledTimes(1);

      // Missing capability without method
      const legacyHostCtx = createMockV1Context();
      expect(hasShutdownNegotiation(legacyHostCtx)).toBe(false);
      const noop1 = registerShutdownHandler(legacyHostCtx, handler);
      expect(() => {
        noop1();
        noop1();
      }).not.toThrow();

      // Missing capability even when method exists on object
      const methodWithoutCapSpy = vi.fn();
      const methodOnlyCtx = createMockV1Context({
        onShutdownRequest: methodWithoutCapSpy,
      });
      expect(hasShutdownNegotiation(methodOnlyCtx)).toBe(false);
      const noop2 = registerShutdownHandler(methodOnlyCtx, handler);
      expect(methodWithoutCapSpy).not.toHaveBeenCalled();
      expect(() => {
        noop2();
        noop2();
      }).not.toThrow();

      // Capability present without method must fail guard
      const capOnlyCtx = createMockV1Context({
        capabilities: new Set([IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY]),
      });
      expect(hasShutdownNegotiation(capOnlyCtx)).toBe(false);
      const noop3 = registerShutdownHandler(capOnlyCtx, handler);
      expect(() => {
        noop3();
        noop3();
      }).not.toThrow();
    });
  },
);
