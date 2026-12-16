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
      expect(parse(["profile", "set", "--name", "Wei"]).options).toEqual({
        name: "Wei",
      });
      expect(help()).toMatch(/^\s+doctor\s+/m);
      expect(help()).toMatch(/^\s+profile\s+/m);
      expect(help("doctor")).toContain("doctor [--fix [--yes]]");
      expect(help("profile set")).toContain(
        "profile set [--name NAME] [--description TEXT]",
      );
      expect(() => parse(["setup", "--yes"])).toThrow("Unknown command");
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
        `Work${" ".repeat(url.length - 4 + 2)}${name}  ${cid}\n  ipab fs get ipab://Work/${path}\n` +
          `${url}  ${name}  ${cid}\n  ipab fs get ${reference}`,
      );
      expect(JSON.stringify({ matches })).toBe(json);
      expect(
        parseNameReference(
          formatSearchResults(matches.slice(0, 1)).split("ipab fs get ")[1]!,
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
            `  ipab fs get ipab://${encodeURIComponent(match.alias)}/${encodeURIComponent(match.name)}`,
        ),
      );
    });
    it("parses explicit shared references/raw modes without leaking exec flags to the host", () => {
      expect(
        parse(["exec", "--swarm", cid, "ipab:///apps/hello", "--raw"])
          .positional,
      ).toEqual(["ipab:///apps/hello", "--raw"]);
      expect(() => parse(["exec", "--raw", cid])).toThrow("Unknown option");
      expect(
        parse(["fs", "get", "--raw", "ipab:///apps/hello", "-o", "work"])
          .options,
      ).toEqual({ raw: true, output: "work" });
      expect(parse(["open", "--raw", "ipab:///apps/hello"]).options.raw).toBe(
        true,
      );
      expect(() => parse(["bundle", "assemble", "--with-source"])).toThrow(
        "Unknown option",
      );
      for (const path of [
        "profile show",
        "profile set",
        "swarm status",
        "fs get",
        "fs publish",
      ])
        expect(help(path)).toContain("Examples:");
      expect(() => parse(["--owner-key", "key", "swarm", "status"])).toThrow(
        "Unknown",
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
    it("uses command-local selection for Swarm commands and dual-scope profile", () => {
      expect(() => parse(["swarm", "status", "work"])).toThrow();
      expect(parse(["swarm", "status", "--swarm", "work"]).flags.swarm).toBe(
        "work",
      );
      expect(
        parse(["swarm", "member", "list", "--swarm", "work"]).flags.swarm,
      ).toBe("work");
      expect(
        parse(["profile", "set", "--name", "Wei", "--description", ""]).options,
      ).toEqual({ name: "Wei", description: "" });
      expect(
        parse(["profile", "set", "--swarm", "work", "--name", "Wei"]),
      ).toMatchObject({
        flags: { swarm: "work" },
        path: "profile set",
        options: { name: "Wei" },
      });
      for (const command of [
        "set",
        "create",
        "approve",
        "exclude",
        "pivot",
        "replicate",
        "add",
        "profile",
        "members",
      ])
        expect(() => parse(["swarm", command, url])).toThrow();
      for (const command of ["use", "rm"])
        expect(parse(["swarm", command, url]).positional).toEqual([url]);
    });
    it("keeps refresh options before exec's App boundary and parses swarm management/search", () => {
      expect(
        parse(["swarm", "status", "--swarm", "work", "--no-refresh"]).options,
      ).toEqual({
        "no-refresh": true,
      });
      expect(() =>
        parse(["swarm", "status", "--no-refresh", "--no-refresh"]),
      ).toThrow("Duplicate");
      expect(help("swarm status")).toContain("--refresh");
      expect(
        parse([
          "exec",
          "--swarm",
          "work",
          "--refresh",
          "--log",
          "ipab:///apps/hello",
          "--refresh",
        ]).options,
      ).toEqual({ refresh: true, log: true });
      expect(
        parse(["exec", "--refresh", "ipab:///apps/hello", "--refresh"])
          .positional,
      ).toEqual(["ipab:///apps/hello", "--refresh"]);
      for (const args of [
        ["fs", "get", "--refresh", "hello"],
        ["open", "--refresh", "hello"],
        ["fs", "search", "--refresh", "hello"],
      ])
        expect(parse(args).options.refresh).toBe(true);
      for (const args of [
        ["exec", "--refresh", "--no-refresh", "hello"],
        ["fs", "get", "--refresh", "--no-refresh", "hello"],
        ["open", "--refresh", "--no-refresh", "hello"],
        ["fs", "search", "--refresh", "--no-refresh", "hello"],
      ])
        expect(() => parse(args)).toThrow("mutually exclusive");
      expect(() =>
        parse(["fs", "search", "--swarm", "work", "--current", "hello"]),
      ).toThrow("mutually exclusive");
      expect(
        parse(["fs", "search", "hello", "--all-swarms", "--refresh"]).options,
      ).toEqual({
        "all-swarms": true,
        refresh: true,
      });
      for (const args of [
        ["fs", "search", "hello", "--all-swarms", "--current"],
        ["fs", "search", "hello", "--swarm", "work", "--all-swarms"],
      ])
        expect(() => parse(args)).toThrow("mutually exclusive");
      for (const path of ["swarm list", "swarm use", "swarm rm", "fs search"])
        expect(help(path)).toContain("Examples:");
      expect(parse(["fs", "search", "--help"]).help).toBe(true);
      expect(() =>
        parse(["swarm", "update", "--swarm", "work", "--name", "Team"]),
      ).toThrow();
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
      expect(() => parse(["fs", "get", "--output"])).toThrow("needs a value");
      expect(() => parse(["fs", "get", "--output", "--raw"])).toThrow(
        "needs a value",
      );
      expect(() => parse(["fs", "get", "--output", ""])).toThrow(
        "needs a value",
      );
      expect(() => parse(["fs", "search", "q", "--unknown-flag"])).toThrow(
        "Unknown option",
      );

      // Search and binding mutual exclusions
      expect(() =>
        parse(["fs", "search", "q", "--swarm", "work", "--current"]),
      ).toThrow("mutually exclusive");
      expect(() =>
        parse(["fs", "search", "q", "--all-swarms", "--current"]),
      ).toThrow("mutually exclusive");
      expect(() =>
        parse(["fs", "search", "q", "--swarm", "work", "--all-swarms"]),
      ).toThrow("mutually exclusive");
      expect(() =>
        parse(["binding", "list", "--swarm", "a", "--swarm", "b"]),
      ).toThrow("Duplicate option --swarm");

      // Skill set/rm validation
      expect(() => parse(["skill", "set", "src"])).toThrow(
        "--global and/or at least one --schema",
      );
      expect(() =>
        parse(["skill", "set", "src", "--schema", "not-a-cid"]),
      ).toThrow();
      expect(() => parse(["skill", "rm"])).toThrow();
      expect(() => parse(["skill", "rm", "Bad_Name"])).toThrow(
        "Invalid global Skill name",
      );
      expect(() => parse(["skill", "rm", "--schema", "not-a-cid"])).toThrow();

      // Session rm and template rm guards
      expect(() => parse(["swarm", "status", "work"])).toThrow();
      expect(() =>
        parse(["session", "rm", "id-1", "--status", "crashed"]),
      ).toThrow("not both");
      expect(() => parse(["session", "rm"])).toThrow();
      expect(() => parse(["template", "rm", "my-tpl"])).toThrow("--expect");

      // fs cat --offset and --bytes bounds
      expect(() => parse(["fs", "cat", "docs/a", "--offset", "abc"])).toThrow(
        "Invalid --offset",
      );
      expect(() =>
        parse(["fs", "cat", "docs/a", "--offset", "99999999999999999999"]),
      ).toThrow("Invalid --offset");
      expect(() => parse(["fs", "cat", "docs/a", "--bytes", "abc"])).toThrow(
        "Invalid --bytes",
      );
      expect(() => parse(["fs", "cat", "docs/a", "--bytes", "0"])).toThrow(
        "Invalid --bytes",
      );
      expect(() =>
        parse(["fs", "cat", "docs/a", "--bytes", "99999999999999999999"]),
      ).toThrow("Invalid --bytes");
    });
  },
);
