import { describe, expect, it } from "vitest";
import { parse, help, formatSearchResults } from "../src/cli.js";
import { parseNameReference } from "../src/swarm.js";
import {
  effectiveConfig,
  parseValue,
  validateUserConfig,
} from "../src/config.js";

describe(
  "MVP command and persisted configuration contracts",
  { tags: ["unit"] },
  () => {
    const cid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    const url = `https://pointer.example/v1/${"a".repeat(16)}/${"b".repeat(16)}`;
    it("exposes doctor repairs alongside account-wide profiles without restoring setup", () => {
      expect(parse(["doctor", "--fix", "--yes"]).options).toEqual({
        fix: true,
        yes: true,
      });
      expect(parse(["profile", "--name", "Wei"]).options).toEqual({
        name: "Wei",
      });
      expect(help()).toMatch(/^\s+doctor\s+/m);
      expect(help()).toMatch(/^\s+profile\s+/m);
      expect(help("doctor")).toContain("doctor [--fix [--yes]]");
      expect(help("profile")).toContain(
        "profile [--name NAME] [--description TEXT]",
      );
      expect(() => parse(["setup", "--yes"])).toThrow("ipab doctor");
    });
    it("prints local alias commands while preserving cross-device JSON references", () => {
      const name = "issues/Hello #1!'()";
      const path = "issues/Hello%20%231%21%27%28%29";
      const reference = `ipab://${encodeURIComponent(url)}/${path}`;
      const matches = [
        { swarm: url, alias: "Work", name, reference, targetCid: cid },
        { swarm: url, alias: null, name, reference, targetCid: cid },
      ];
      const json = JSON.stringify({ matches });
      expect(formatSearchResults(matches)).toBe(
        `Work${" ".repeat(url.length - 4 + 2)}${name}  ${cid}\n  ipab get ipab://Work/${path}\n` +
          `${url}  ${name}  ${cid}\n  ipab get ${reference}`,
      );
      expect(JSON.stringify({ matches })).toBe(json);
      expect(
        parseNameReference(
          formatSearchResults(matches.slice(0, 1)).split("ipab get ")[1]!,
        ),
      ).toEqual({ swarm: "Work", name });
      expect(formatSearchResults([])).toBe("No matching Names.");
    });
    it("aligns search columns by display width after escaping control characters", () => {
      const matches = [
        { alias: "team", name: "long-name" },
        { alias: "\u56e2\u961f", name: "e\u0301" },
        { alias: "\u{1f600}", name: "a\nb" },
      ].map((entry) => ({
        ...entry,
        swarm: url,
        reference: "unchanged",
        targetCid: cid,
      }));
      const rows = formatSearchResults(matches).split("\n");
      expect(rows[0]).toBe(`team  long-name  ${cid}`);
      expect(rows[2]).toBe(`\u56e2\u961f  e\u0301          ${cid}`);
      expect(rows[4]).toBe(`\u{1f600}    a\\nb       ${cid}`);
      expect(rows).toHaveLength(6);
      expect(rows.filter((_, index) => index % 2 === 1)).toEqual(
        matches.map(
          (match) =>
            `  ipab get ipab://${encodeURIComponent(match.alias)}/${encodeURIComponent(match.name)}`,
        ),
      );
    });
    it("parses explicit shared references/raw modes without leaking exec flags to the host", () => {
      expect(
        parse(["--swarm", cid, "exec", "ipab:///apps/hello", "--raw"])
          .positional,
      ).toEqual(["ipab:///apps/hello", "--raw"]);
      expect(() => parse(["exec", "--raw", cid])).toThrow("Expected APP");
      expect(
        parse(["get", "--raw", "ipab:///apps/hello", "-o", "work"]).options,
      ).toEqual({ raw: true, output: "work" });
      expect(parse(["open", "--raw", "ipab:///apps/hello"]).options.raw).toBe(
        true,
      );
      expect(() => parse(["build", "--with-source"])).toThrow("Unknown option");
      for (const path of ["swarm profile", "swarm status", "get", "publish"])
        expect(help(path)).toContain("Examples:");
      expect(() => parse(["--owner", "key", "swarm", "status"])).toThrow(
        "Unknown global",
      );
    });
    it("round-trips stored swarm settings and honors flag precedence", () => {
      const user = validateUserConfig({
        "swarm.default": parseValue("swarm.default", url, true),
      });
      expect(user["swarm.default"]).toBe(url);
      expect(
        effectiveConfig(user, { json: false }, {}).find(
          (item) => item.key === "swarm.default",
        ),
      ).toMatchObject({ value: url, source: "user" });
      expect(
        effectiveConfig(user, { json: false, swarm: url }, {}).find(
          (item) => item.key === "swarm.default",
        ),
      ).toMatchObject({ value: url, source: "flag" });
      expect(validateUserConfig({ "swarm.default": null })).toEqual({
        "swarm.default": null,
      });
      expect(() =>
        validateUserConfig({ "swarm.default": "not-a-cid" }),
      ).toThrow("Malformed");
    });
    it("uses global selection only for existing Swarms and keeps personal profiles independent", () => {
      for (const command of ["status", "profile", "members"]) {
        expect(() => parse(["swarm", command, "work"])).toThrow(
          "--swarm URL_OR_ALIAS",
        );
        expect(parse(["--swarm", "work", "swarm", command]).flags.swarm).toBe(
          "work",
        );
      }
      expect(
        parse(["profile", "--name", "Wei", "--description", ""]).options,
      ).toEqual({ name: "Wei", description: "" });
      expect(() => parse(["--swarm", "work", "profile"])).toThrow(
        "account-wide",
      );
      expect(parse(["swarm", "profile", "--name", "Wei"]).options).toEqual({
        name: "Wei",
      });
      expect(() =>
        parse([
          "swarm",
          "profile",
          "--address",
          "/ip4/192.168.1.2/tcp/4001/p2p/PEER",
        ]),
      ).toThrow(/retired/i);
      expect(parse(["swarm", "set", "work", url, "--yes"]).options).toEqual({
        yes: true,
      });
      for (const command of [
        "create",
        "request",
        "approve",
        "exclude",
        "pivot",
        "replicate",
        "add",
      ])
        expect(() => parse(["swarm", command, url])).toThrow(/retired/i);
      for (const command of ["use", "remove"])
        expect(parse(["swarm", command, url]).positional).toEqual([url]);
    });
    it("keeps force options before exec's App boundary and parses swarm management/search", () => {
      expect(
        parse(["--swarm", "work", "swarm", "status", "--local"]).options,
      ).toEqual({
        local: true,
      });
      expect(() => parse(["swarm", "status", "--local", "--local"])).toThrow(
        "Duplicate",
      );
      expect(help("swarm status")).toContain("--refresh");
      expect(
        parse([
          "--swarm",
          "work",
          "exec",
          "--force",
          "--log",
          "ipab:///apps/hello",
          "--force",
        ]).options,
      ).toEqual({ force: true, log: true });
      expect(
        parse(["exec", "--force", "ipab:///apps/hello", "--force"]).positional,
      ).toEqual(["ipab:///apps/hello", "--force"]);
      for (const command of ["get", "open", "search"])
        expect(parse([command, "--force", "hello"]).options.force).toBe(true);
      for (const command of ["exec", "get", "open", "search"])
        expect(() =>
          parse([command, "--force", "--no-force", "hello"]),
        ).toThrow("mutually exclusive");
      expect(() =>
        parse(["--swarm", "work", "search", "--current", "hello"]),
      ).toThrow("mutually exclusive");
      expect(parse(["search", "hello", "--all", "--force"]).options).toEqual({
        all: true,
        force: true,
      });
      for (const args of [
        ["search", "hello", "--all", "--current"],
        ["--swarm", "work", "search", "hello", "--all"],
      ])
        expect(() => parse(args)).toThrow("mutually exclusive");
      expect(parse(["swarm", "set", "work", url]).positional).toEqual([
        "work",
        url,
      ]);
      for (const flag of ["-h", "--help"])
        expect(parse(["swarm", "set", flag]).help).toBe(true);
      expect(() => parse(["swarm", "set"])).toThrow(
        "swarm set ALIAS CONFIG_URL",
      );
      expect(() => parse(["swarm", "set", "work"])).toThrow(
        "swarm set ALIAS CONFIG_URL",
      );
      for (const path of [
        "swarm list",
        "swarm set",
        "swarm use",
        "swarm remove",
        "search",
      ])
        expect(help(path)).toContain("Examples:");
      expect(parse(["search", "--help"]).help).toBe(true);
      expect(() =>
        parse(["--swarm", "work", "swarm", "update", "--name", "Team"]),
      ).toThrow(/retired/i);
    });
    it("validates the daemon sync interval and applies environment precedence", () => {
      expect(parseValue("swarm.syncInterval", "default", true)).toBe(60);
      expect(parseValue("swarm.syncInterval", "1", true)).toBe(1);
      expect(parseValue("swarm.syncInterval", "86400", true)).toBe(86400);
      for (const value of [0, -1, 0.5, Infinity, 86401, null, "1e3", ""])
        expect(() => parseValue("swarm.syncInterval", value, true)).toThrow(
          "1 to 86400",
        );
      expect(
        effectiveConfig(
          { "swarm.syncInterval": 120 },
          { json: false },
          { IPAB_SWARM_SYNC_INTERVAL: "15" },
        ).find((item) => item.key === "swarm.syncInterval"),
      ).toMatchObject({ value: 15, source: "env" });
      expect(() =>
        effectiveConfig({}, { json: false }, { IPAB_SWARM_SYNC_INTERVAL: "0" }),
      ).toThrow("1 to 86400");
    });
    it("validates cache configuration and resolves alias selection", () => {
      expect(parseValue("swarm.cacheTtl", "0", true)).toBe(0);
      expect(parseValue("swarm.cacheTtl", "300", true)).toBe(300);
      expect(parseValue("swarm.cacheTtl", "default", true)).toBe(300);
      for (const value of [-1, 1.5, Infinity, 86401, null, "1e3"])
        expect(() => parseValue("swarm.cacheTtl", value, true)).toThrow(
          "0 to 86400",
        );
      expect(parseValue("swarm.forceRefresh", "true", true)).toBe(true);
      expect(() => parseValue("swarm.forceRefresh", "yes", true)).toThrow(
        "true or false",
      );
      expect(parseValue("swarm.listen", "default", true)).toBe("lan");
      expect(parseValue("swarm.listen", "lan", true)).toBe("lan");
      expect(parseValue("swarm.listen", "loopback", true)).toBe("loopback");
      for (const value of ["", "listen", "0.0.0.0", "127.0.0.1", null])
        expect(() => parseValue("swarm.listen", value, true)).toThrow(
          "lan or loopback",
        );
      expect(
        effectiveConfig({}, { json: false }, {}).find(
          (item) => item.key === "swarm.listen",
        ),
      ).toMatchObject({ value: "lan", source: "default" });
      expect(
        effectiveConfig(
          {},
          { json: false },
          { IPAB_SWARM_LISTEN: "loopback" },
        ).find((item) => item.key === "swarm.listen"),
      ).toMatchObject({ value: "loopback", source: "env" });
      expect(
        effectiveConfig(
          { "swarm.listen": "loopback" },
          { json: false },
          {},
        ).find((item) => item.key === "swarm.listen"),
      ).toMatchObject({ value: "loopback", source: "user" });
      expect(() =>
        effectiveConfig({}, { json: false }, { IPAB_SWARM_LISTEN: "public" }),
      ).toThrow("lan or loopback");
      const resolve = (alias: string) => {
        if (alias !== "work") throw new Error("Unknown alias");
        return url;
      };
      expect(
        effectiveConfig({}, { json: false, swarm: "work" }, {}, resolve).find(
          (item) => item.key === "swarm.default",
        ),
      ).toMatchObject({ value: url, source: "flag" });
    });
    it.each(["", "unknown", cid, url])(
      "ignores legacy IPAB_SWARM=%j without changing selection",
      (value) => {
        const env = { IPAB_SWARM: value };
        expect(effectiveConfig({}, { json: false }, env)).toEqual(
          effectiveConfig({}, { json: false }, {}),
        );
        expect(
          effectiveConfig({ "swarm.default": url }, { json: false }, env),
        ).toEqual(
          effectiveConfig({ "swarm.default": url }, { json: false }, {}),
        );
        const resolve = (alias: string) => {
          if (alias !== "work") throw new Error("Unknown alias");
          return url;
        };
        const flags = { json: false, swarm: "work" };
        expect(
          effectiveConfig({ "swarm.default": url }, flags, env, resolve),
        ).toEqual(
          effectiveConfig({ "swarm.default": url }, flags, {}, resolve),
        );
      },
    );
    it("diagnoses an unencoded configuration URL without echoing it", () => {
      const reference =
        "ipab://https://private:secret@service.example/v1/scope/config/notes";
      expect(() => parseNameReference(reference)).toThrow(
        /unencoded configuration URL.*entire configuration URL.*each Name path segment.*ipab search/i,
      );
      expect(() => parseNameReference(reference)).not.toThrow(/secret/);
    });
    it.each([
      [
        "ipab://Work%/notes",
        "Malformed percent-encoding in IPAB URI authority",
      ],
      ["ipab://Work/a%C0%AF", "Malformed percent-encoding in IPAB URI path"],
      ["ipab://Work/a%2fb", "Invalid IPAB URI path separator"],
      ["ipab://Work/a%5Cb", "Invalid IPAB URI path separator"],
      ["ipab://Work/%2e%2e/b", "Invalid IPAB URI path"],
      ["ipab://Work/a?b", "Invalid IPAB URI path"],
      ["ipab://user@Work/a", "Invalid IPAB URI authority"],
      [`ipab://${encodeURIComponent(`${url}?secret`)}/a`, "exact /v1/"],
    ])("classifies invalid URI %s", (reference, diagnostic) => {
      expect(() => parseNameReference(reference)).toThrow(diagnostic);
      expect(() => parseNameReference(reference)).not.toThrow(/old.*CID/i);
    });
    it("parses IPAB URI authorities without changing case and decodes bounded formal Names", () => {
      expect(parseNameReference(`ipab://${cid}/Apps/Hello`)).toEqual({
        swarm: cid,
        name: "Apps/Hello",
      });
      expect(parseNameReference("ipab://Work/Apps/Hello")).toEqual({
        swarm: "Work",
        name: "Apps/Hello",
      });
      expect(
        parseNameReference("ipab:///documents/hello%20%23%E4%B8%96%E7%95%8C"),
      ).toEqual({
        name: "documents/hello #世界",
      });
      expect(parseNameReference(cid)).toBeUndefined();
      expect(parseNameReference("reader")).toBeUndefined();
      expect(parseNameReference("ipab:///")).toEqual({ name: "" });
      for (const reference of [
        "name:apps/hello",
        "ipab:apps/hello",
        "ipab://work",
        "ipab://work/a?query",
        "ipab://work/a#fragment",
        "ipab://user@work/a",
        "ipab://work:80/a",
        "ipab:///a b",
        "ipab:///a//b",
        "ipab:///a/../b",
        "ipab:///a/%2e%2e/b",
        "ipab:///a%2fb",
        "ipab:///a%5cb",
        "ipab:///a%00b",
        "ipab:///a%252fb",
        "ipab:///a%",
        "ipab:///a%C0%AF",
        `ipab:///${"a".repeat(257)}`,
      ])
        expect(() => parseNameReference(reference), reference).toThrow();
    });

    it("enforces parse() syntax guards for mutual exclusions, skills, fs cat bounds, and legacy target forms", () => {
      // Missing value or unexpected flag for value option
      expect(() => parse(["get", "--output"])).toThrow("needs a value");
      expect(() => parse(["get", "--output", "--raw"])).toThrow(
        "needs a value",
      );
      expect(() => parse(["get", "--output", ""])).toThrow("needs a value");
      expect(() => parse(["search", "q", "--unknown-flag"])).toThrow(
        "Unknown option",
      );

      // Search and register mutual exclusions
      expect(() =>
        parse(["--swarm", "work", "search", "q", "--current"]),
      ).toThrow("mutually exclusive");
      expect(() => parse(["search", "q", "--all", "--current"])).toThrow(
        "mutually exclusive",
      );
      expect(() => parse(["--swarm", "work", "search", "q", "--all"])).toThrow(
        "mutually exclusive",
      );
      expect(() =>
        parse(["--swarm", "a", "--swarm", "b", "register", "list"]),
      ).toThrow("at most once");

      // Skills set/remove validation
      expect(() => parse(["skills", "set", "src"])).toThrow(
        "--global and/or at least one --type",
      );
      expect(() =>
        parse(["skills", "set", "src", "--type", "not-a-cid"]),
      ).toThrow();
      expect(() => parse(["skills", "remove"])).toThrow(
        "--global NAME and/or at least one --type",
      );
      expect(() => parse(["skills", "remove", "--global", "Bad_Name"])).toThrow(
        "Invalid global Skill name",
      );
      expect(() =>
        parse(["skills", "remove", "--type", "not-a-cid"]),
      ).toThrow();

      // Profile --swarm and legacy swarm positionals
      expect(() => parse(["--swarm", "work", "profile"])).toThrow(
        "account-wide",
      );
      expect(() => parse(["swarm", "status", "work"])).toThrow(
        "no longer supported",
      );
      expect(() =>
        parse(["history", "remove", "id-1", "--status", "failed"]),
      ).toThrow("not both");
      expect(() => parse(["history", "remove"])).toThrow("not both");

      // Builtin pin/unpin guard and templates remove --expect guard
      expect(() => parse(["pin", "builtin:swarm-explorer"])).toThrow(
        "read-only",
      );
      expect(() => parse(["unpin", "builtin:swarm-explorer"])).toThrow(
        "read-only",
      );
      expect(() => parse(["templates", "remove", "my-tpl"])).toThrow(
        "--expect",
      );

      // fs cat --offset and --limit bounds
      expect(() => parse(["fs", "cat", "docs/a", "--offset", "abc"])).toThrow(
        "Invalid --offset",
      );
      expect(() =>
        parse(["fs", "cat", "docs/a", "--offset", "99999999999999999999"]),
      ).toThrow("Invalid --offset");
      expect(() => parse(["fs", "cat", "docs/a", "--limit", "abc"])).toThrow(
        "Invalid --limit",
      );
      expect(() => parse(["fs", "cat", "docs/a", "--limit", "0"])).toThrow(
        "Invalid --limit",
      );
      expect(() =>
        parse(["fs", "cat", "docs/a", "--limit", "99999999999999999999"]),
      ).toThrow("Invalid --limit");
    });
  },
);
