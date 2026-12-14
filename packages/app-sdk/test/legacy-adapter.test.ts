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
} from "../src/index.js";

const originalIpab = globalThis.ipab;
const sampleCid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

function setGlobalIpab(value: unknown): void {
  (globalThis as { ipab: unknown }).ipab = value;
}

afterEach(() => {
  setGlobalIpab(originalIpab);
  vi.restoreAllMocks();
});

describe(
  "TC-03: standalone legacy-adapter for pre-v1 runtimes",
  { tags: ["unit"] },
  () => {
    it("adapts pre-v1 context with abiVersion 0, caches wrapper, and rejects minAbiVersion >= 1", async () => {
      const legacy = {
        appCid: sampleCid,
        readFile: vi.fn(),
        output: {
          writeFile: vi.fn().mockResolvedValue("bafywritten"),
          link: vi.fn().mockResolvedValue(undefined),
        },
      };
      setGlobalIpab(legacy);

      expect(hasAppContext()).toBe(true);
      const adapted = getAppContext();
      expect(getAppContext()).toBe(adapted);

      expect(adapted.abiVersion).toBe(0);
      expect(adapted.appCid).toBe(sampleCid);
      expect(adapted.capabilities.has("vfs")).toBe(true);
      expect(adapted.capabilities.has("output")).toBe(true);
      expect(adapted.capabilities.has("channels")).toBe(false);
      expect(adapted.capabilities.has("open-session")).toBe(false);
      expect(adapted.capabilities.has("raw-block")).toBe(false);

      try {
        getAppContext({ minAbiVersion: 1 });
        expect.unreachable("Expected ABI_UNSUPPORTED");
      } catch (err) {
        expect(err).toBeInstanceOf(IpabAbiError);
        expect((err as IpabAbiError).code).toBe("ABI_UNSUPPORTED");
      }

      await expect(adapted.get(sampleCid)).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "ABI_UNSUPPORTED",
      });
      await expect(adapted.openChannel("ipab.test.echo")).rejects.toMatchObject(
        {
          name: "IpabAbiError",
          code: "ABI_UNSUPPORTED",
        },
      );
    });

    it("delegates put() for ReadableStream and { cid } to legacy output methods", async () => {
      const writeFile = vi.fn().mockResolvedValue("bafywritten");
      const link = vi.fn().mockResolvedValue(undefined);
      setGlobalIpab({
        appCid: sampleCid,
        readFile: vi.fn(),
        output: { writeFile, link },
      });

      const adapted = getAppContext();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      });
      const ac = new AbortController();

      const writtenCid = await adapted.put("a.txt", stream, {
        signal: ac.signal,
      });
      expect(writtenCid).toBe("bafywritten");
      expect(writeFile).toHaveBeenCalledWith("a.txt", stream, {
        signal: ac.signal,
      });

      const linkedCid = await adapted.put(
        "b.txt",
        { cid: sampleCid },
        { signal: ac.signal },
      );
      expect(linkedCid).toBe(sampleCid);
      expect(link).toHaveBeenCalledWith("b.txt", sampleCid, {
        signal: ac.signal,
      });

      // Aborted signal before call
      ac.abort(new Error("stop"));
      await expect(
        adapted.put("c.txt", { cid: sampleCid }, { signal: ac.signal }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_ABORTED",
      });

      // Invalid content
      await expect(
        adapted.put("d.txt", "raw-string" as never),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
    });

    it("throws ABI_UNSUPPORTED from put() when legacy output methods are missing", async () => {
      setGlobalIpab({
        appCid: sampleCid,
        readFile: vi.fn(),
      });

      const adapted = getAppContext();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });

      await expect(adapted.put("a.txt", stream)).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "ABI_UNSUPPORTED",
      });
      await expect(
        adapted.put("b.txt", { cid: sampleCid }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "ABI_UNSUPPORTED",
      });
    });

    it("preserves legacy Open and RawBlock extensions on the adapted context", async () => {
      const blockBytes = new Uint8Array([9, 8, 7]);
      const legacy = {
        appCid: sampleCid,
        readFile: vi.fn(),
        readBlock: vi.fn().mockResolvedValue(blockBytes),
        beginOpenSession: vi.fn().mockResolvedValue(undefined),
        cancelOpenSession: vi.fn().mockResolvedValue(undefined),
        deriveBundle: vi.fn().mockResolvedValue("bafyderived"),
        submitBundleResult: vi.fn().mockResolvedValue(undefined),
        reportOpenSession: vi.fn().mockResolvedValue(undefined),
      };
      setGlobalIpab(legacy);

      const adapted = getAppContext();
      expect(hasOpenExtension(adapted)).toBe(true);
      expect(hasRawBlockExtension(adapted)).toBe(true);

      const openCtx = requireOpenExtension(adapted);
      await openCtx.beginOpenSession(sampleCid, { supportedTypes: ["doc"] });
      expect(legacy.beginOpenSession).toHaveBeenCalledWith(sampleCid, {
        supportedTypes: ["doc"],
      });
      expect(await openCtx.deriveBundle(sampleCid, {})).toBe("bafyderived");
      expect(
        await openCtx.deriveBundle(
          sampleCid,
          {},
          { previewPath: ".bundle-preview.yaml" },
        ),
      ).toBe("bafyderived");
      expect(legacy.deriveBundle).toHaveBeenLastCalledWith(
        sampleCid,
        {},
        { previewPath: ".bundle-preview.yaml" },
      );
      await openCtx.submitBundleResult("bafyderived");
      await openCtx.cancelOpenSession();
      await openCtx.reportOpenSession?.({ phase: "ready" });
      expect(legacy.reportOpenSession).toHaveBeenCalledWith({ phase: "ready" });

      const rawCtx = requireRawBlockExtension(adapted);
      expect(await rawCtx.readBlock(sampleCid, { maxBytes: 1024 })).toBe(
        blockBytes,
      );
      expect(legacy.readBlock).toHaveBeenCalledWith(sampleCid, {
        maxBytes: 1024,
      });
    });

    it("does not expose shutdown-negotiation on ABI 0 adapted contexts", () => {
      const strayOnShutdown = vi.fn();
      setGlobalIpab({
        appCid: sampleCid,
        readFile: vi.fn(),
        onShutdownRequest: strayOnShutdown,
      });

      const adapted = getAppContext();
      expect(adapted.abiVersion).toBe(0);
      expect(
        adapted.capabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY),
      ).toBe(false);
      expect(hasShutdownNegotiation(adapted)).toBe(false);

      const dispose = registerShutdownHandler(adapted, () => ({
        accepted: true,
      }));
      expect(strayOnShutdown).not.toHaveBeenCalled();
      expect(() => {
        dispose();
        dispose();
      }).not.toThrow();
    });
  },
);
