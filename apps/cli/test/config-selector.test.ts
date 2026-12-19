import { describe, expect, it, vi } from "vitest";
import { parse, validateSwarmDefaultSelector } from "../src/cli/parse.js";
import { runSwarmCommand } from "../src/cli/swarm-commands.js";
import type { CliCommandContext } from "../src/cli/context.js";
import {
  LOCAL_SWARM_URL,
  validateUserConfig,
  type ConfigItem,
} from "../src/config.js";
import { HostError } from "../src/host-error.js";

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

describe(
  "config set swarm.default selector parsing",
  { tags: ["unit"] },
  () => {
    it("accepts local, alias-shaped selectors, canonical URLs, and default", () => {
      for (const value of [
        "local",
        "default",
        "work",
        "team-hub_1.dev",
        LOCAL_SWARM_URL,
        "https://hub.example.com",
        "https://hub.example.com/nested",
        "http://127.0.0.1:4242",
      ]) {
        expect(() => {
          validateSwarmDefaultSelector(value);
        }).not.toThrow();
        const parsed = parse(["config", "set", "swarm.default", value]);
        expect(parsed.path).toBe("config set");
        expect(parsed.positional).toEqual(["swarm.default", value]);
      }
    });

    it("rejects malformed URLs, credentials, reserved schemes, empty/invalid aliases, CIDs, and other invalid keys", () => {
      const syntaxInvalid = [
        "",
        "   ",
        "bad alias",
        "team/sub",
        "team\\sub",
        "a".repeat(65),
        "local://",
        "local:work",
        "ftp://hub.example.com",
        "http://example.com",
        "https://user:pass@hub.example.com",
        "https://hub.example.com?q=1",
        "https://hub.example.com#frag",
        "ipab://local/notes/a",
        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        "://broken",
      ];
      for (const value of syntaxInvalid) {
        expect(() => parse(["config", "set", "swarm.default", value])).toThrow(
          HostError,
        );
        try {
          parse(["config", "set", "swarm.default", value]);
        } catch (cause) {
          expect((cause as HostError).exitCode).toBe(2);
        }
      }

      expect(() =>
        parse(["config", "set", "swarm.default", SAMPLE_CID]),
      ).toThrow(/old Swarm CID protocol is unsupported/i);

      expect(() => parse(["config", "set", "history.limit", "0"])).toThrow(
        HostError,
      );
    });

    it("keeps raw aliases invalid in stored user config validation", () => {
      expect(() => validateUserConfig({ "swarm.default": "local" })).toThrow(
        HostError,
      );
      expect(() => validateUserConfig({ "swarm.default": "work" })).toThrow(
        HostError,
      );
      expect(
        validateUserConfig({ "swarm.default": LOCAL_SWARM_URL })[
          "swarm.default"
        ],
      ).toBe(LOCAL_SWARM_URL);
    });
  },
);

describe("config set swarm.default CLI dispatch", { tags: ["mock"] }, () => {
  function makeContext(options: {
    readonly value: string;
    readonly items: ConfigItem[];
    readonly setConfig: ReturnType<typeof vi.fn>;
    readonly json?: boolean;
  }) {
    const out: string[] = [];
    const err: string[] = [];
    const parsed = parse([
      "config",
      "set",
      "swarm.default",
      options.value,
      ...(options.json ? ["--json"] : []),
    ]);
    const emit = (data: unknown, text: string) => {
      out.push(options.json ? JSON.stringify(data) : text);
    };
    const ctx = {
      parsed,
      io: {
        out: (line: string) => out.push(line),
        err: (line: string) => err.push(line),
        in: () => Promise.resolve(""),
      },
      client: {
        host: {
          setConfig: options.setConfig,
          resetConfig: vi.fn(),
        },
      },
      emit,
      registeredSwarms: [],
      resolveSwarm: vi.fn(),
      items: options.items,
      selection: vi.fn(),
      requireSwarm: vi.fn(),
      first: parsed.positional[0],
      second: parsed.positional[1],
    } as unknown as CliCommandContext;
    return { ctx, out, err };
  }

  it("sends exactly one PUT with raw selector and separates JSON stdout from masked stderr warning", async () => {
    const setConfig = vi.fn().mockResolvedValue({
      key: "swarm.default",
      value: LOCAL_SWARM_URL,
      source: "user",
      effectiveSource: "env",
      effectiveValue: "http://127.0.0.1:4242",
    });
    const { ctx, out, err } = makeContext({
      value: "local",
      items: [
        {
          key: "swarm.default",
          value: "http://127.0.0.1:4242",
          source: "env",
        },
      ],
      setConfig,
      json: true,
    });

    expect(await runSwarmCommand(ctx)).toBe(0);
    expect(setConfig).toHaveBeenCalledTimes(1);
    expect(setConfig).toHaveBeenCalledWith("swarm.default", "local", {
      fromString: true,
    });
    expect(JSON.parse(out.join("\n"))).toEqual({
      key: "swarm.default",
      value: LOCAL_SWARM_URL,
      source: "user",
    });
    expect(err).toEqual(["Warning: saved user value is masked by env."]);
  });

  it("propagates unknown alias resolution failure after one PUT without modifying prior state", async () => {
    const setConfig = vi
      .fn()
      .mockRejectedValue(
        new HostError('Unknown swarm alias "missing". Run ipab swarm list.'),
      );
    const { ctx } = makeContext({
      value: "missing",
      items: [
        {
          key: "swarm.default",
          value: LOCAL_SWARM_URL,
          source: "default",
        },
      ],
      setConfig,
      json: true,
    });

    await expect(runSwarmCommand(ctx)).rejects.toThrow(
      /Unknown swarm alias "missing"/,
    );
    expect(setConfig).toHaveBeenCalledTimes(1);
  });

  it("does not invoke PUT when CLI selector syntax validation rejects input", () => {
    const setConfig = vi.fn();
    expect(() =>
      makeContext({
        value: "local://",
        items: [],
        setConfig,
        json: true,
      }),
    ).toThrow(HostError);
    expect(setConfig).not.toHaveBeenCalled();
  });
});
