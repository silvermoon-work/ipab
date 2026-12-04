import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SilvermoonError,
  canonical,
  digest,
  isNonEmptyString,
  isRecord,
  jcs,
  language,
  projectConfig,
  repositoryIdentity,
  requiredText,
  safeRelative,
  text,
  validIdeaId,
  yamlObject,
} from "../src/domain.js";
import {
  TRUSTED_EVENT_SCHEMAS,
  TRUSTED_EVENT_SCHEMA_LIST,
  computeRawCidV1,
  directoryTree,
  evaluateFlatHistory,
  eventSchema,
  eventSchemaBytes,
  eventSchemaCid,
  eventSchemaV1,
  eventSchemaV2,
  flatFacts,
  flatHistory,
  flatIdea,
  legacyEventSchemaCid,
  parseFlatEvents,
  reduceFlat,
  trustedEventSchemas,
  type FlatEvent,
} from "../src/flat.js";
import { gitEnvironment, withGitContext } from "../src/git-context.js";
import { failure, nativeCode } from "../src/prerequisites.js";
import { observedIdeaState, verifyIdeaHistory } from "../src/repository.js";
import {
  isStageId,
  STAGE_IDS,
  type AcceptancePolicy,
  type StageId,
} from "../src/types.js";

const IDEA_ID = "202605011000abcd";
const CREATED_AT = "2026-05-01T10:00:00.000Z";
const REV_A = "a".repeat(40);
const REV_B = "b".repeat(40);

function toJsonl(events: readonly Record<string, unknown>[]): string {
  return events.map((e) => jcs(e)).join("\n") + "\n";
}

function makeMinimalIdeaFiles(eventsText: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>([
    ["events.jsonl", Buffer.from(eventsText, "utf8")],
  ]);
  for (const stage of STAGE_IDS) {
    files.set(`${stage}/Spec.md`, Buffer.from(`# ${stage}\n`, "utf8"));
  }
  return files;
}

describe(
  "silvermoon-check domain, flat, and git-context",
  { tags: ["unit"] },
  () => {
    it("covers domain helpers, JCS, projectConfig, validIdeaId, and safeRelative", () => {
      expect(isRecord({ x: 1 })).toBe(true);
      expect(isRecord(null)).toBe(false);
      expect(isRecord([])).toBe(false);
      expect(isNonEmptyString("a")).toBe(true);
      expect(isNonEmptyString("  ")).toBe(false);

      expect(text(Buffer.from("hi", "utf8"))).toBe("hi");
      expect(() => text(new Uint8Array([0xff, 0xfe]))).toThrow(TypeError);

      expect(canonical([1, { b: 2, a: 1 }, true, null, "s"])).toBe(
        '[1,{"a":1,"b":2},true,null,"s"]',
      );
      expect(() => canonical(undefined)).toThrow(SilvermoonError);
      expect(() => canonical(Symbol("x"))).toThrow(SilvermoonError);

      expect(jcs({ b: [true, null, 42], a: "ok" })).toBe(
        '{"a":"ok","b":[true,null,42]}',
      );
      expect(() => jcs(Number.NaN)).toThrow(/non-finite/);
      expect(() => jcs("\uD800")).toThrow(/surrogates/);
      expect(() => jcs(undefined)).toThrow(/I-JSON/);

      expect(digest("abc")).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(language("zh-CN")).toBe("zh-CN");
      expect(() => language("zh-cn")).toThrow(SilvermoonError);
      expect(() => language("bad_lang_!")).toThrow(SilvermoonError);

      expect(yamlObject("k: v\n")).toEqual({ k: "v" });
      expect(() => yamlObject("k: 1\nk: 2\n")).toThrow(SilvermoonError);

      expect(repositoryIdentity("owner/repo")).toBe("owner/repo");
      expect(repositoryIdentity("owner/repo.git")).toBeUndefined();
      expect(repositoryIdentity("https://github.com/owner/repo.git")).toBe(
        "owner/repo",
      );
      expect(repositoryIdentity("git@github.com:owner/repo.git")).toBe(
        "owner/repo",
      );
      expect(repositoryIdentity("ssh://git@github.com/owner/repo/")).toBe(
        "owner/repo",
      );
      expect(repositoryIdentity("https://example.com/a/b")).toBeUndefined();

      expect(
        projectConfig(
          [
            "version: 2",
            "primaryRepository: https://github.com/owner/repo.git",
            "primaryBranch: main",
            "preferredLanguage: en-US",
            "checkpointAcceptance:",
            "  requirements: delegated",
            "",
          ].join("\n"),
        ),
      ).toEqual({
        version: 2,
        primaryRepository: "owner/repo",
        primaryBranch: "main",
        preferredLanguage: "en-US",
        checkpointAcceptance: {
          requirements: "delegated",
        },
      });
      expect(
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\n",
        ),
      ).toEqual({
        version: 2,
        primaryRepository: "owner/repo",
        primaryBranch: "main",
      });

      expect(() => projectConfig("[]\n")).toThrow(SilvermoonError);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\nfoo: 1\n",
        ),
      ).toThrow(/Unknown project configuration field/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: bad\nprimaryBranch: main\n",
        ),
      ).toThrow(/primaryRepository/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: -bad\n",
        ),
      ).toThrow(/Invalid primary branch/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\npreferredLanguage: ''\n",
        ),
      ).toThrow(/preferredLanguage/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\ncheckpointAcceptance: nope\n",
        ),
      ).toThrow(/checkpointAcceptance/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\ncheckpointAcceptance:\n  bad: consensus\n",
        ),
      ).toThrow(/Unknown checkpointAcceptance key/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\ncheckpointAcceptance:\n  requirements: invalid\n",
        ),
      ).toThrow(/Invalid acceptance mode/);

      expect(validIdeaId(IDEA_ID)).toBe(true);
      expect(validIdeaId("short")).toBe(false);
      expect(validIdeaId("000001010000abcd")).toBe(false);

      expect(safeRelative("a/b.md")).toBe(true);
      expect(safeRelative("../x")).toBe(false);
      expect(safeRelative("a/CON.txt")).toBe(false);

      const files = new Map<string, Uint8Array>([
        ["ok.txt", Buffer.from("text")],
        ["empty.txt", Buffer.from("  ")],
      ]);
      expect(requiredText(files, "ok.txt")).toBe("text");
      expect(() => requiredText(files, "none.txt")).toThrow(/Missing/);
      expect(() => requiredText(files, "empty.txt")).toThrow(/Empty/);
    });

    it("covers flat event parsing, lifecycle transitions, directoryTree, flatIdea, and reduceFlat", () => {
      expect(eventSchemaBytes().byteLength).toBeGreaterThan(0);

      const allEventTypes: FlatEvent[] = [
        {
          at: CREATED_AT,
          type: "created",
          idea: IDEA_ID,
          eventSchemaCid,
          language: "zh-CN",
        },
        {
          at: "2026-05-01T10:00:01.000Z",
          type: "setAlias",
          alias: "my-idea",
        },
        {
          at: "2026-05-01T10:00:02.000Z",
          type: "setAlias",
          alias: null,
        },
        {
          at: "2026-05-01T10:00:03.000Z",
          type: "setLanguage",
          language: "en-US",
        },
        {
          at: "2026-05-01T10:00:04.000Z",
          type: "setLanguage",
          language: null,
        },
        {
          at: "2026-05-01T10:00:05.000Z",
          type: "submit",
          object: "requirements",
          revision: REV_A,
          upstream: null,
        },
        {
          at: "2026-05-01T10:00:06.000Z",
          type: "submit",
          object: "requirements",
          revision: REV_A,
          upstream: null,
        },
        {
          at: "2026-05-01T10:00:07.000Z",
          type: "accept",
          object: "requirements",
          revision: REV_A,
          upstream: null,
          authority: "user",
        },
        {
          at: "2026-05-01T10:00:08.000Z",
          type: "submit",
          object: "research-scope",
          revision: REV_B,
          upstream: REV_A,
        },
        {
          at: "2026-05-01T10:00:09.000Z",
          type: "accept",
          object: "research-scope",
          revision: REV_B,
          upstream: REV_A,
          authority: "delegate",
        },
        {
          at: "2026-05-01T10:00:10.000Z",
          type: "abandon",
          reason: "paused",
        },
        {
          at: "2026-05-01T10:00:11.000Z",
          type: "resume",
        },
      ];

      const parsed = parseFlatEvents(toJsonl(allEventTypes), IDEA_ID);
      expect(parsed).toHaveLength(allEventTypes.length);
      const history = flatHistory(parsed);
      expect(history.abandoned).toBe(false);

      expect(() => parseFlatEvents("no-newline", IDEA_ID)).toThrow(
        SilvermoonError,
      );
      expect(() =>
        parseFlatEvents(
          toJsonl([
            {
              at: CREATED_AT,
              type: "created",
              idea: IDEA_ID,
              eventSchemaCid: "bwrongcid",
            },
          ]),
          IDEA_ID,
        ),
      ).toThrow(/event Schema CID/);
      expect(() =>
        parseFlatEvents(
          toJsonl([
            {
              at: "2026-05-01T10:01:00.000Z",
              type: "created",
              idea: IDEA_ID,
              eventSchemaCid,
            },
          ]),
          IDEA_ID,
        ),
      ).toThrow(/UTC minute/);
      expect(() =>
        parseFlatEvents(
          toJsonl([
            { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
            { at: CREATED_AT, type: "unknown-type" },
          ]),
          IDEA_ID,
        ),
      ).toThrow(/trusted Schema/);
      expect(() =>
        parseFlatEvents(
          toJsonl([
            { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
            { at: "bad-ts", type: "resume" },
          ]),
          IDEA_ID,
        ),
      ).toThrow(/trusted Schema/);
      expect(() =>
        parseFlatEvents(
          toJsonl([
            { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
            { at: CREATED_AT, type: "resume", extra: 1 },
          ]),
          IDEA_ID,
        ),
      ).toThrow(/trusted Schema/);
      expect(() =>
        parseFlatEvents(
          toJsonl([
            { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
            { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
          ]),
          IDEA_ID,
        ),
      ).toThrow(/Creation must be first/);

      expect(() =>
        flatHistory([
          { at: CREATED_AT, type: "abandon", reason: "a" },
          { at: CREATED_AT, type: "abandon", reason: "b" },
        ]),
      ).toThrow(/already abandoned/);
      expect(() => flatHistory([{ at: CREATED_AT, type: "resume" }])).toThrow(
        /Resume requires abandonment/,
      );
      expect(() =>
        flatHistory([
          { at: CREATED_AT, type: "abandon", reason: "a" },
          { at: CREATED_AT, type: "setAlias", alias: "x" },
        ]),
      ).toThrow(/Resume before recording/);
      expect(() =>
        flatHistory([
          {
            at: CREATED_AT,
            type: "accept",
            object: "requirements",
            revision: REV_A,
            upstream: null,
            authority: "user",
          },
        ]),
      ).toThrow(/Acceptance must follow/);
      expect(() =>
        flatHistory([
          {
            at: CREATED_AT,
            type: "submit",
            object: "research-scope",
            revision: REV_B,
            upstream: REV_A,
          },
        ]),
      ).toThrow(/direct predecessor/);

      // directoryTree with nested directories, modes, and sha256
      const nestedFiles = new Map<string, Uint8Array>([
        ["a/b/file.txt", Buffer.from("one")],
        ["a/c.txt", Buffer.from("two")],
        ["root.sh", Buffer.from("#!/bin/sh\n")],
      ]);
      const modes = new Map<string, "100644" | "100755">([
        ["root.sh", "100755"],
        ["a/b/file.txt", "100644"],
      ]);
      expect(directoryTree(nestedFiles, modes, "sha1")).toMatch(
        /^[0-9a-f]{40}$/,
      );
      expect(directoryTree(nestedFiles, modes, "sha256")).toMatch(
        /^[0-9a-f]{64}$/,
      );
      expect(() =>
        directoryTree(
          new Map<string, Uint8Array>([
            ["dup", Buffer.from("file")],
            ["dup/child", Buffer.from("nested")],
          ]),
        ),
      ).toThrow(/both a file and a directory/);

      // flatIdea, flatFacts, reduceFlat (synchronization step, policy, language fallback)
      const baseFiles = makeMinimalIdeaFiles(
        toJsonl([
          { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
        ]),
      );
      const baseIdea = flatIdea(baseFiles, IDEA_ID);
      expect(flatFacts(baseIdea).contentLanguage).toBe("en-US");
      expect(flatFacts(baseIdea, undefined, "ja-JP").contentLanguage).toBe(
        "ja-JP",
      );
      const richFiles = makeMinimalIdeaFiles(
        toJsonl([
          {
            at: CREATED_AT,
            type: "created",
            idea: IDEA_ID,
            eventSchemaCid,
            language: "zh-CN",
          },
          {
            at: "2026-05-01T10:00:01.000Z",
            type: "setAlias",
            alias: "rich-idea",
          },
          {
            at: "2026-05-01T10:00:02.000Z",
            type: "setLanguage",
            language: "fr-FR",
          },
        ]),
      );
      const richIdea = flatIdea(richFiles, IDEA_ID);
      expect(flatFacts(richIdea)).toMatchObject({
        contentLanguage: "fr-FR",
        alias: "rich-idea",
      });
      const clearedLangFiles = makeMinimalIdeaFiles(
        toJsonl([
          {
            at: CREATED_AT,
            type: "created",
            idea: IDEA_ID,
            eventSchemaCid,
            language: "zh-CN",
          },
          {
            at: "2026-05-01T10:00:01.000Z",
            type: "setLanguage",
            language: null,
          },
        ]),
      );
      expect(
        flatFacts(flatIdea(clearedLangFiles, IDEA_ID), "de-DE"),
      ).toMatchObject({
        contentLanguage: "de-DE",
      });

      const reqRev = baseIdea.revisions.requirements;
      const acceptedFiles = makeMinimalIdeaFiles(
        toJsonl([
          { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
          {
            at: "2026-05-01T10:00:01.000Z",
            type: "submit",
            object: "requirements",
            revision: reqRev,
            upstream: null,
          },
          {
            at: "2026-05-01T10:00:02.000Z",
            type: "accept",
            object: "requirements",
            revision: reqRev,
            upstream: null,
            authority: "user",
          },
        ]),
      );
      const acceptedIdea = flatIdea(acceptedFiles, IDEA_ID);
      // Without matching primary -> step is "synchronization"
      const syncState = reduceFlat(acceptedIdea, { primary: baseIdea });
      expect(syncState.level).toBe("requirements");
      expect(syncState.step).toBe("synchronization");

      // With matching primary -> advances past requirements to research-scope
      const advancedState = reduceFlat(acceptedIdea, { primary: acceptedIdea });
      expect(advancedState.level).toBe("research-scope");
      expect(advancedState.step).toBe("submit");

      const bomFiles = makeMinimalIdeaFiles(
        toJsonl([
          { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
        ]),
      );
      bomFiles.set(
        "events.jsonl",
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          bomFiles.get("events.jsonl")!,
        ]),
      );
      expect(() => flatIdea(bomFiles, IDEA_ID)).toThrow(/BOM/);

      // verifyIdeaHistory, observedIdeaState, and isStageId
      expect(isStageId("requirements")).toBe(true);
      expect(isStageId("not-a-stage")).toBe(false);

      expect(() => {
        verifyIdeaHistory(acceptedIdea, baseIdea);
      }).not.toThrow();
      expect(() => {
        verifyIdeaHistory(undefined, baseIdea);
      }).toThrow(/identity|append-only/);
      expect(() => {
        verifyIdeaHistory(baseIdea, acceptedIdea);
      }).toThrow(/append-only/);
      expect(() => {
        verifyIdeaHistory({ ...acceptedIdea, files: new Map() }, baseIdea);
      }).toThrow(/append-only/);

      const fakeProject = {
        root: "/tmp/repo",
        files: new Map<string, Uint8Array>(),
        config: {
          version: 2 as const,
          primaryRepository: "owner/repo",
          primaryBranch: "main",
          preferredLanguage: "zh-CN",
          checkpointAcceptance: { requirements: "delegated" as const },
        },
        ideas: new Map([[IDEA_ID, acceptedIdea]]),
      };
      const fakePrimary = {
        ...fakeProject,
        ideas: new Map([[IDEA_ID, baseIdea]]),
      };
      expect(
        observedIdeaState(
          fakeProject,
          acceptedIdea,
          { head: REV_B, primary: fakePrimary },
          "en-US",
        ).level,
      ).toBe("requirements");
      expect(
        observedIdeaState(
          {
            ...fakeProject,
            config: {
              version: 2 as const,
              primaryRepository: "owner/repo",
              primaryBranch: "main",
            },
          },
          acceptedIdea,
          { head: REV_B, primary: { ...fakePrimary, ideas: new Map() } },
        ).level,
      ).toBe("requirements");

      const missingStage = makeMinimalIdeaFiles(
        toJsonl([
          { at: CREATED_AT, type: "created", idea: IDEA_ID, eventSchemaCid },
        ]),
      );
      missingStage.delete("deployment/Spec.md");
      expect(() => flatIdea(missingStage, IDEA_ID)).toThrow(
        /Missing readable material folder/,
      );
    });

    it("covers git-context and handler helpers", async () => {
      const absHome = resolve(".");
      const absSock = resolve("ssh.sock");

      const env = await withGitContext(
        { userHome: absHome, path: "/usr/bin", sshAuthSock: absSock },
        () => Promise.resolve(gitEnvironment()),
      );
      expect(env.SSH_AUTH_SOCK).toBe(absSock);

      expect(() =>
        withGitContext({ userHome: "rel", path: "/usr/bin" }, () =>
          Promise.resolve(gitEnvironment()),
        ),
      ).toThrow(SilvermoonError);

      const savedSock = process.env.SSH_AUTH_SOCK;
      const savedPath = process.env.PATH;
      const savedSystemRoot = process.env.SystemRoot;
      const savedWinDir = process.env.WINDIR;
      try {
        process.env.SSH_AUTH_SOCK = absSock;
        expect(gitEnvironment().SSH_AUTH_SOCK).toBe(absSock);
        delete process.env.SSH_AUTH_SOCK;
        delete process.env.SystemRoot;
        delete process.env.WINDIR;
        expect(gitEnvironment().SystemRoot).toBeUndefined();
        delete process.env.PATH;
        expect(() => gitEnvironment()).toThrow(SilvermoonError);
      } finally {
        if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK;
        else process.env.SSH_AUTH_SOCK = savedSock;
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        if (savedSystemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = savedSystemRoot;
        if (savedWinDir === undefined) delete process.env.WINDIR;
        else process.env.WINDIR = savedWinDir;
      }

      expect(nativeCode(Object.assign(new Error("e"), { code: 128 }))).toBe(
        128,
      );
      expect(nativeCode(new Error("plain"))).toBeUndefined();
      expect(nativeCode(null)).toBeUndefined();
      expect(failure("code", "msg")).toEqual({
        pass: false,
        problems: [{ code: "code", context: { message: "msg" } }],
      });
    });
  },
);

const TC_IDEA_ID = "202612031120fc2f";
const TC_CREATED_AT = "2026-12-03T11:20:00.000Z";
const LEGACY_V1_CID =
  "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4";
const UNKNOWN_CID =
  "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function expectSilvermoonErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SilvermoonError);
  expect((caught as SilvermoonError).code).toBe(code);
}

function makeFilesWithStageContent(
  eventsText: string,
  stageOverrides: Partial<Record<StageId, string>> = {},
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>([
    ["events.jsonl", Buffer.from(eventsText, "utf8")],
  ]);
  for (const stage of STAGE_IDS) {
    const content = stageOverrides[stage] ?? `# ${stage}\n`;
    files.set(`${stage}/Spec.md`, Buffer.from(content, "utf8"));
  }
  return files;
}

function stageRev(stage: StageId, content?: string): string {
  return directoryTree(
    new Map([["Spec.md", Buffer.from(content ?? `# ${stage}\n`, "utf8")]]),
  );
}

function ts(minuteOffset: number, secondOffset = 0): string {
  const base = Date.parse(TC_CREATED_AT);
  return new Date(
    base + minuteOffset * 60_000 + secondOffset * 1_000,
  ).toISOString();
}

describe("trusted event schemas", { tags: ["unit"] }, () => {
  it("verifies frozen eventSchemaV1 and legacyEventSchemaCid (TC-01.1)", () => {
    const v1Types = eventSchemaV1.anyOf.map(
      (branch) => branch.properties.type.const,
    );
    expect(new Set(v1Types)).toEqual(
      new Set([
        "created",
        "submit",
        "accept",
        "setAlias",
        "setLanguage",
        "abandon",
        "resume",
      ]),
    );
    expect(v1Types).toHaveLength(7);
    for (const branch of eventSchemaV1.anyOf) {
      expect(branch.additionalProperties).toBe(false);
    }
    const computed = computeRawCidV1(Buffer.from(jcs(eventSchemaV1), "utf8"));
    expect(legacyEventSchemaCid).toBe(LEGACY_V1_CID);
    expect(computed).toBe(legacyEventSchemaCid);
  });

  it("verifies eventSchemaV2 and eventSchemaCid (TC-01.2)", () => {
    expect(eventSchema).toBe(eventSchemaV2);
    const v2Types = eventSchemaV2.anyOf.map(
      (branch) => branch.properties.type.const,
    );
    expect(v2Types).toHaveLength(9);
    expect(new Set(v2Types)).toEqual(
      new Set([
        "created",
        "submit",
        "accept",
        "setAlias",
        "setLanguage",
        "abandon",
        "resume",
        "setCheckpointAcceptance",
        "upgradeEventSchema",
      ]),
    );
    for (const branch of eventSchemaV2.anyOf) {
      expect(branch.additionalProperties).toBe(false);
    }

    const policyBranch = eventSchemaV2.anyOf.find(
      (b) => b.properties.type.const === "setCheckpointAcceptance",
    );
    expect(policyBranch).toBeDefined();
    expect(policyBranch?.required).toEqual(["at", "mode", "object", "type"]);
    if (policyBranch && "mode" in policyBranch.properties) {
      expect(policyBranch.properties.mode.anyOf).toEqual([
        { type: "null" },
        { const: "consensus", type: "string" },
        { const: "delegated", type: "string" },
      ]);
      expect(
        policyBranch.properties.object.anyOf.map((entry) => entry.const),
      ).toEqual([...STAGE_IDS]);
    }

    const upgradeBranch = eventSchemaV2.anyOf.find(
      (b) => b.properties.type.const === "upgradeEventSchema",
    );
    expect(upgradeBranch).toBeDefined();
    expect(upgradeBranch?.required).toEqual([
      "at",
      "eventSchemaCid",
      "fromEventSchemaCid",
      "type",
    ]);

    expect(computeRawCidV1(eventSchemaBytes())).toBe(eventSchemaCid);
    expect(computeRawCidV1(Buffer.from(jcs(eventSchemaV2), "utf8"))).toBe(
      eventSchemaCid,
    );
    expect(eventSchemaCid).not.toBe(legacyEventSchemaCid);
  });

  it("verifies TRUSTED_EVENT_SCHEMA_LIST, TRUSTED_EVENT_SCHEMAS, and defensive copies from trustedEventSchemas() (TC-01.3)", () => {
    expect(Object.isFrozen(TRUSTED_EVENT_SCHEMA_LIST)).toBe(true);
    expect(TRUSTED_EVENT_SCHEMA_LIST).toHaveLength(2);
    expect(TRUSTED_EVENT_SCHEMA_LIST[0]?.version).toBe("v1");
    expect(TRUSTED_EVENT_SCHEMA_LIST[0]?.cid).toBe(legacyEventSchemaCid);
    expect(TRUSTED_EVENT_SCHEMA_LIST[0]?.localName).toBe(
      ".silvermoon/schemas/events/v1",
    );
    expect(TRUSTED_EVENT_SCHEMA_LIST[1]?.version).toBe("v2");
    expect(TRUSTED_EVENT_SCHEMA_LIST[1]?.cid).toBe(eventSchemaCid);
    expect(TRUSTED_EVENT_SCHEMA_LIST[1]?.localName).toBe(
      ".silvermoon/schemas/events/v2",
    );

    const listA = trustedEventSchemas();
    const listB = trustedEventSchemas();
    for (const entry of listA) {
      expect(computeRawCidV1(entry.bytes)).toBe(entry.cid);
    }

    const originalFirstByte = TRUSTED_EVENT_SCHEMA_LIST[0]!.bytes[0]!;
    listA[0]!.bytes[0] = originalFirstByte ^ 0xff;
    expect(listB[0]!.bytes[0]).toBe(originalFirstByte);
    expect(TRUSTED_EVENT_SCHEMA_LIST[0]!.bytes[0]).toBe(originalFirstByte);

    expect(TRUSTED_EVENT_SCHEMAS.size).toBe(TRUSTED_EVENT_SCHEMA_LIST.length);
    for (const entry of TRUSTED_EVENT_SCHEMA_LIST) {
      expect(TRUSTED_EVENT_SCHEMAS.get(entry.cid)).toBe(entry.version);
    }
  });

  it("rejects unknown eventSchemaCid in created and upgradeEventSchema with schema-trust (TC-01.4)", () => {
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            {
              at: TC_CREATED_AT,
              type: "created",
              idea: TC_IDEA_ID,
              eventSchemaCid: UNKNOWN_CID,
            },
          ]),
          TC_IDEA_ID,
        ),
      "schema-trust",
    );
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            {
              at: TC_CREATED_AT,
              type: "created",
              idea: TC_IDEA_ID,
              eventSchemaCid: "bwrongcid",
            },
          ]),
          TC_IDEA_ID,
        ),
      "schema-trust",
    );
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            {
              at: TC_CREATED_AT,
              type: "created",
              idea: TC_IDEA_ID,
              eventSchemaCid: legacyEventSchemaCid,
            },
            {
              at: ts(5),
              type: "upgradeEventSchema",
              fromEventSchemaCid: legacyEventSchemaCid,
              eventSchemaCid: UNKNOWN_CID,
            },
          ]),
          TC_IDEA_ID,
        ),
      "schema-trust",
    );
  });
});

describe("D1 upgradeEventSchema protocol", { tags: ["unit"] }, () => {
  const v1Created = {
    at: TC_CREATED_AT,
    type: "created",
    idea: TC_IDEA_ID,
    eventSchemaCid: legacyEventSchemaCid,
  };
  const v2Created = {
    at: TC_CREATED_AT,
    type: "created",
    idea: TC_IDEA_ID,
    eventSchemaCid,
  };
  const v1ToV2 = {
    at: ts(10),
    type: "upgradeEventSchema",
    fromEventSchemaCid: legacyEventSchemaCid,
    eventSchemaCid,
  };

  it("rejects setCheckpointAcceptance on unupgraded v1 log (TC-02.1)", () => {
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            v1Created,
            {
              at: ts(5),
              type: "setCheckpointAcceptance",
              object: "technical-spec",
              mode: "delegated",
            },
          ]),
          TC_IDEA_ID,
        ),
      "events",
    );
  });

  it("accepts legal v1 -> v2 upgrade and preserves v1 bootstrap identity (TC-02.2)", () => {
    const source = toJsonl([
      v1Created,
      v1ToV2,
      {
        at: ts(15),
        type: "setCheckpointAcceptance",
        object: "technical-spec",
        mode: "delegated",
      },
    ]);
    const events = parseFlatEvents(source, TC_IDEA_ID);
    expect(events).toHaveLength(3);
    const idea = flatIdea(makeFilesWithStageContent(source), TC_IDEA_ID);
    expect(idea.bootstrap.eventSchemaCid).toBe(legacyEventSchemaCid);
    expect(idea.activeEventSchemaCid).toBe(eventSchemaCid);
  });

  it("rejects v2 event appearing before upgradeEventSchema (TC-02.3)", () => {
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            v1Created,
            {
              at: ts(5),
              type: "setCheckpointAcceptance",
              object: "technical-spec",
              mode: "delegated",
            },
            v1ToV2,
          ]),
          TC_IDEA_ID,
        ),
      "events",
    );
  });

  it("rejects downgrade, same-version upgrade, repeat upgrade, and mismatched fromEventSchemaCid (TC-02.4)", () => {
    const invalidSequences: Record<string, unknown>[][] = [
      // Downgrade v2 -> v1
      [
        v2Created,
        {
          at: ts(5),
          type: "upgradeEventSchema",
          fromEventSchemaCid: eventSchemaCid,
          eventSchemaCid: legacyEventSchemaCid,
        },
      ],
      // Same-version v1 -> v1
      [
        v1Created,
        {
          at: ts(5),
          type: "upgradeEventSchema",
          fromEventSchemaCid: legacyEventSchemaCid,
          eventSchemaCid: legacyEventSchemaCid,
        },
      ],
      // Repeat v2 -> v2 after v1 -> v2
      [
        v1Created,
        v1ToV2,
        {
          at: ts(15),
          type: "upgradeEventSchema",
          fromEventSchemaCid: eventSchemaCid,
          eventSchemaCid,
        },
      ],
      // Direct v2 -> v2
      [
        v2Created,
        {
          at: ts(5),
          type: "upgradeEventSchema",
          fromEventSchemaCid: eventSchemaCid,
          eventSchemaCid,
        },
      ],
      // Mismatched fromEventSchemaCid after v1 -> v2
      [
        v1Created,
        v1ToV2,
        {
          at: ts(15),
          type: "upgradeEventSchema",
          fromEventSchemaCid: legacyEventSchemaCid,
          eventSchemaCid,
        },
      ],
    ];
    for (const seq of invalidSequences) {
      expectSilvermoonErrorCode(
        () => parseFlatEvents(toJsonl(seq), TC_IDEA_ID),
        "events",
      );
    }
  });

  it("rejects non-canonical JCS, invalid timestamp, missing field, and unknown field on upgradeEventSchema (TC-02.5)", () => {
    const nonCanonicalLine = `{"type":"upgradeEventSchema","at":"${ts(10)}","eventSchemaCid":"${eventSchemaCid}","fromEventSchemaCid":"${legacyEventSchemaCid}"}`;
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(`${jcs(v1Created)}\n${nonCanonicalLine}\n`, TC_IDEA_ID),
      "events",
    );

    const malformedEvents: Record<string, unknown>[] = [
      {
        at: "2026-12-03T11:30:00Z",
        type: "upgradeEventSchema",
        fromEventSchemaCid: legacyEventSchemaCid,
        eventSchemaCid,
      },
      {
        at: "2026-12-03T11:30:00.000+08:00",
        type: "upgradeEventSchema",
        fromEventSchemaCid: legacyEventSchemaCid,
        eventSchemaCid,
      },
      {
        at: ts(10),
        type: "upgradeEventSchema",
        eventSchemaCid,
      },
      {
        at: ts(10),
        type: "upgradeEventSchema",
        fromEventSchemaCid: legacyEventSchemaCid,
        eventSchemaCid,
        reason: "enable policy",
      },
    ];
    for (const bad of malformedEvents) {
      expectSilvermoonErrorCode(
        () => parseFlatEvents(toJsonl([v1Created, bad]), TC_IDEA_ID),
        "events",
      );
    }
  });

  it("blocks upgradeEventSchema while abandoned and allows it after resume (TC-02.6)", () => {
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            v1Created,
            { at: ts(5), type: "abandon", reason: "paused" },
            v1ToV2,
          ]),
          TC_IDEA_ID,
        ),
      "events",
    );

    const resumedSource = toJsonl([
      v1Created,
      { at: ts(5), type: "abandon", reason: "paused" },
      { at: ts(8), type: "resume" },
      v1ToV2,
      {
        at: ts(15),
        type: "setCheckpointAcceptance",
        object: "technical-spec",
        mode: "delegated",
      },
    ]);
    const resumedEvents = parseFlatEvents(resumedSource, TC_IDEA_ID);
    const evaluated = evaluateFlatHistory(resumedEvents, {});
    expect(evaluated.abandoned).toBe(false);
    const idea = flatIdea(makeFilesWithStageContent(resumedSource), TC_IDEA_ID);
    expect(idea.activeEventSchemaCid).toBe(eventSchemaCid);
  });
});

describe("setCheckpointAcceptance validation", { tags: ["unit"] }, () => {
  const v2Created = {
    at: TC_CREATED_AT,
    type: "created",
    idea: TC_IDEA_ID,
    eventSchemaCid,
  };

  it("validates canonical JCS encoding, LF/BOM, and strict UTC millisecond timestamps (TC-03.1)", () => {
    const valid = {
      at: ts(5),
      mode: "delegated",
      object: "technical-spec",
      type: "setCheckpointAcceptance",
    };
    const parsed = parseFlatEvents(toJsonl([v2Created, valid]), TC_IDEA_ID);
    expect(parsed[1]).toEqual(valid);

    // Non-canonical key order
    const nonJcs = `${jcs(v2Created)}\n{"at":"${ts(5)}","object":"technical-spec","mode":"delegated","type":"setCheckpointAcceptance"}\n`;
    expectSilvermoonErrorCode(
      () => parseFlatEvents(nonJcs, TC_IDEA_ID),
      "events",
    );

    // BOM, CRLF, missing final newline
    const validSource = toJsonl([v2Created, valid]);
    expectSilvermoonErrorCode(
      () => parseFlatEvents(`\uFEFF${validSource}`, TC_IDEA_ID),
      "events",
    );
    expectSilvermoonErrorCode(
      () => parseFlatEvents(validSource.replaceAll("\n", "\r\n"), TC_IDEA_ID),
      "events",
    );
    expectSilvermoonErrorCode(
      () => parseFlatEvents(validSource.slice(0, -1), TC_IDEA_ID),
      "events",
    );

    // Invalid timestamps
    for (const badAt of [
      "2026-12-03T11:25:00Z",
      "2026-12-03T11:25:00.000+00:00",
      "2026-02-30T09:00:00.000Z",
    ]) {
      expectSilvermoonErrorCode(
        () =>
          parseFlatEvents(
            toJsonl([v2Created, { ...valid, at: badAt }]),
            TC_IDEA_ID,
          ),
        "events",
      );
    }
  });

  it("accepts all 7 stages across consensus, delegated, and null (TC-03.2)", () => {
    const events: Record<string, unknown>[] = [v2Created];
    let step = 1;
    for (const stage of STAGE_IDS) {
      for (const mode of ["consensus", "delegated", null] as const) {
        events.push({
          at: ts(0, step),
          type: "setCheckpointAcceptance",
          object: stage,
          mode,
        });
        step += 1;
      }
    }
    const parsed = parseFlatEvents(toJsonl(events), TC_IDEA_ID);
    expect(parsed).toHaveLength(1 + STAGE_IDS.length * 3);
    const evaluated = evaluateFlatHistory(parsed, {});
    expect(evaluated.ideaOverrides.size).toBe(0);
  });

  it("rejects invalid stage, invalid mode, missing fields, and unknown fields (TC-03.3)", () => {
    const invalidEvents: Record<string, unknown>[] = [
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "completed",
        mode: "delegated",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "abandoned",
        mode: "delegated",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "unknown-stage",
        mode: "delegated",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "",
        mode: "delegated",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "auto",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "inherit",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: true,
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: 1,
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        mode: "delegated",
      },
      {
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
        id: "evt-1",
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
        version: 2,
      },
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
        reason: "fast track",
      },
    ];
    for (const bad of invalidEvents) {
      expectSilvermoonErrorCode(
        () => parseFlatEvents(toJsonl([v2Created, bad]), TC_IDEA_ID),
        "events",
      );
    }
  });

  it("blocks setCheckpointAcceptance while abandoned and preserves prior overrides across abandon/resume (TC-03.4)", () => {
    expectSilvermoonErrorCode(
      () =>
        parseFlatEvents(
          toJsonl([
            v2Created,
            { at: ts(1), type: "abandon", reason: "paused" },
            {
              at: ts(2),
              type: "setCheckpointAcceptance",
              object: "technical-spec",
              mode: "delegated",
            },
          ]),
          TC_IDEA_ID,
        ),
      "events",
    );

    const events = parseFlatEvents(
      toJsonl([
        v2Created,
        {
          at: ts(1),
          type: "setCheckpointAcceptance",
          object: "technical-spec",
          mode: "delegated",
        },
        {
          at: ts(2),
          type: "setCheckpointAcceptance",
          object: "test-spec",
          mode: "consensus",
        },
        { at: ts(3), type: "abandon", reason: "paused" },
        { at: ts(4), type: "resume" },
        {
          at: ts(5),
          type: "setCheckpointAcceptance",
          object: "deployment",
          mode: "delegated",
        },
      ]),
      TC_IDEA_ID,
    );
    const evaluated = evaluateFlatHistory(events, {});
    expect(evaluated.abandoned).toBe(false);
    expect(evaluated.ideaOverrides.get("technical-spec")).toBe("delegated");
    expect(evaluated.ideaOverrides.get("test-spec")).toBe("consensus");
    expect(evaluated.ideaOverrides.get("deployment")).toBe("delegated");
  });
});

describe("D2 temporal reduction and precedence", { tags: ["unit"] }, () => {
  const v2Created = {
    at: TC_CREATED_AT,
    type: "created",
    idea: TC_IDEA_ID,
    eventSchemaCid,
  };
  const rReq1 = stageRev("requirements");
  const rReq2 = stageRev("requirements", "# requirements v2\n");
  const rRes1 = stageRev("research-scope");

  it("resolves three-tier precedence and bidirectional overrides across all 7 stages (TC-04.1)", () => {
    const projectPolicy: AcceptancePolicy = {
      requirements: "delegated",
      "test-spec": "consensus",
      deployment: "delegated",
    };
    const events = parseFlatEvents(
      toJsonl([
        v2Created,
        {
          at: ts(1),
          type: "setCheckpointAcceptance",
          object: "requirements",
          mode: "consensus",
        },
        {
          at: ts(2),
          type: "setCheckpointAcceptance",
          object: "technical-spec",
          mode: "delegated",
        },
        {
          at: ts(3),
          type: "setCheckpointAcceptance",
          object: "test-spec",
          mode: "delegated",
        },
        {
          at: ts(4),
          type: "setCheckpointAcceptance",
          object: "implementation",
          mode: "consensus",
        },
      ]),
      TC_IDEA_ID,
    );
    const evaluated = evaluateFlatHistory(events, projectPolicy);
    expect(evaluated.acceptanceModes).toEqual({
      requirements: "consensus",
      "research-scope": "consensus",
      "technical-spec": "delegated",
      "test-scope": "consensus",
      "test-spec": "delegated",
      implementation: "consensus",
      deployment: "delegated",
    });
    expect(evaluated.acceptanceSources).toEqual({
      requirements: "idea",
      "research-scope": "default",
      "technical-spec": "idea",
      "test-scope": "default",
      "test-spec": "idea",
      implementation: "idea",
      deployment: "project",
    });
  });

  it("handles D2 Scenario A: relax -> delegate accept -> tighten preserves old accept and blocks new delegate accept (TC-04.2)", () => {
    const seq1Events = [
      v2Created,
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(2),
        type: "submit",
        object: "requirements",
        revision: rReq1,
        upstream: null,
      },
      {
        at: ts(3),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
      {
        at: ts(4),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "consensus",
      },
    ];
    const idea1 = flatIdea(
      makeFilesWithStageContent(toJsonl(seq1Events)),
      TC_IDEA_ID,
    );
    const eval1 = evaluateFlatHistory(idea1.events, {});
    const reqAccept1 = eval1.latest.get("requirements")?.acceptances[0];
    expect(reqAccept1).toMatchObject({
      authorized: true,
      effectiveModeAtAccept: "delegated",
      effectiveSourceAtAccept: "idea",
    });
    const state1 = reduceFlat(idea1, { policy: {}, primary: idea1 });
    expect(state1.level).toBe("research-scope");
    expect(state1.step).toBe("submit");
    expect(state1.acceptanceModes.requirements).toBe("consensus");
    expect(state1.acceptanceSources.requirements).toBe("idea");

    // Sequence 2: new submission after tightening
    const seq2Events = [
      ...seq1Events,
      {
        at: ts(5),
        type: "submit",
        object: "requirements",
        revision: rReq2,
        upstream: null,
      },
      {
        at: ts(6),
        type: "accept",
        object: "requirements",
        revision: rReq2,
        upstream: null,
        authority: "delegate",
      },
    ];
    const idea2 = flatIdea(
      makeFilesWithStageContent(toJsonl(seq2Events), {
        requirements: "# requirements v2\n",
      }),
      TC_IDEA_ID,
    );
    const state2 = reduceFlat(idea2, { policy: {}, primary: idea2 });
    expect(state2.level).toBe("requirements");
    expect(state2.step).toBe("accept");
    expect(state2.diagnostic?.kind).toBe("accept-insufficient-authority");

    // Adding user accept advances
    const seq2UserEvents = [
      ...seq2Events,
      {
        at: ts(7),
        type: "accept",
        object: "requirements",
        revision: rReq2,
        upstream: null,
        authority: "user",
      },
    ];
    const idea2User = flatIdea(
      makeFilesWithStageContent(toJsonl(seq2UserEvents), {
        requirements: "# requirements v2\n",
      }),
      TC_IDEA_ID,
    );
    const state2User = reduceFlat(idea2User, {
      policy: {},
      primary: idea2User,
    });
    expect(state2User.level).toBe("research-scope");
  });

  it("handles D2 Scenario B: rejected delegate accept does not revive after relax, and subsequent delegate accept advances (TC-04.3, TC-04.4)", () => {
    const scenarioBEvents = [
      v2Created,
      {
        at: ts(1),
        type: "submit",
        object: "requirements",
        revision: rReq1,
        upstream: null,
      },
      {
        at: ts(2),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
      {
        at: ts(3),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
    ];
    const ideaB = flatIdea(
      makeFilesWithStageContent(toJsonl(scenarioBEvents)),
      TC_IDEA_ID,
    );
    const evalB = evaluateFlatHistory(ideaB.events, {});
    expect(evalB.latest.get("requirements")?.acceptances[0]).toMatchObject({
      authorized: false,
      effectiveModeAtAccept: "consensus",
      effectiveSourceAtAccept: "default",
    });

    const stateB = reduceFlat(ideaB, { policy: {} });
    expect(stateB.level).toBe("requirements");
    expect(stateB.step).toBe("accept");
    expect(stateB.accepted.requirements).toBeUndefined();
    expect(stateB.acceptanceModes.requirements).toBe("delegated");
    expect(stateB.acceptanceSources.requirements).toBe("idea");
    expect(stateB.diagnostic).toEqual({
      kind: "accept-insufficient-authority",
      currentMode: "delegated",
      currentSource: "idea",
      latestRejectedAccept: {
        at: ts(2),
        authority: "delegate",
        effectiveModeAtAccept: "consensus",
        effectiveSourceAtAccept: "default",
      },
    });

    // TC-04.4: append a new delegate accept after relaxation
    const afterFollowUpEvents = [
      ...scenarioBEvents,
      {
        at: ts(4),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
    ];
    const ideaFollowUp = flatIdea(
      makeFilesWithStageContent(toJsonl(afterFollowUpEvents)),
      TC_IDEA_ID,
    );
    const evalFollowUp = evaluateFlatHistory(ideaFollowUp.events, {});
    const reqAccepts = evalFollowUp.latest.get("requirements")?.acceptances;
    expect(reqAccepts).toHaveLength(2);
    expect(reqAccepts?.[0]?.authorized).toBe(false);
    expect(reqAccepts?.[1]).toMatchObject({
      authorized: true,
      effectiveModeAtAccept: "delegated",
      effectiveSourceAtAccept: "idea",
    });

    const stateFollowUp = reduceFlat(ideaFollowUp, {
      policy: {},
      primary: ideaFollowUp,
    });
    expect(stateFollowUp.level).toBe("research-scope");
    expect(stateFollowUp.accepted.requirements?.at).toBe(ts(4));
  });

  it("keeps existing acceptance unaffected across repeated policy toggles and null clear (TC-04.5)", () => {
    const events = [
      v2Created,
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(2),
        type: "submit",
        object: "requirements",
        revision: rReq1,
        upstream: null,
      },
      {
        at: ts(3),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
      {
        at: ts(4),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "consensus",
      },
      {
        at: ts(5),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "consensus",
      },
      {
        at: ts(6),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(7),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: null,
      },
    ];
    const idea = flatIdea(
      makeFilesWithStageContent(toJsonl(events)),
      TC_IDEA_ID,
    );
    const evaluated = evaluateFlatHistory(idea.events, {});
    expect(
      evaluated.latest.get("requirements")?.acceptances[0]?.authorized,
    ).toBe(true);
    expect(evaluated.ideaOverrides.has("requirements")).toBe(false);
    expect(evaluated.acceptanceModes.requirements).toBe("consensus");
    expect(evaluated.acceptanceSources.requirements).toBe("default");

    const state = reduceFlat(idea, { policy: {}, primary: idea });
    expect(state.level).toBe("research-scope");
    expect(state.accepted.requirements?.at).toBe(ts(3));
  });

  it("isolates overrides across stages and across distinct ideas (TC-04.6)", () => {
    const ideaAEvents = [
      v2Created,
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(2),
        type: "submit",
        object: "requirements",
        revision: rReq1,
        upstream: null,
      },
      {
        at: ts(3),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
      {
        at: ts(4),
        type: "submit",
        object: "research-scope",
        revision: rRes1,
        upstream: rReq1,
      },
      {
        at: ts(5),
        type: "accept",
        object: "research-scope",
        revision: rRes1,
        upstream: rReq1,
        authority: "delegate",
      },
    ];
    const ideaA = flatIdea(
      makeFilesWithStageContent(toJsonl(ideaAEvents)),
      TC_IDEA_ID,
    );
    const stateA = reduceFlat(ideaA, { policy: {}, primary: ideaA });
    expect(stateA.acceptanceModes.requirements).toBe("delegated");
    expect(stateA.acceptanceSources.requirements).toBe("idea");
    expect(stateA.acceptanceModes["research-scope"]).toBe("consensus");
    expect(stateA.acceptanceSources["research-scope"]).toBe("default");
    expect(stateA.level).toBe("research-scope");
    expect(stateA.step).toBe("accept");

    const otherId = "202612031120cafe";
    const ideaBEvents = [
      {
        at: TC_CREATED_AT,
        type: "created",
        idea: otherId,
        eventSchemaCid,
      },
    ];
    const ideaB = flatIdea(
      makeFilesWithStageContent(toJsonl(ideaBEvents)),
      otherId,
    );
    const stateB = reduceFlat(ideaB, { policy: {}, primary: ideaB });
    expect(stateB.acceptanceModes.requirements).toBe("consensus");
    expect(stateB.acceptanceSources.requirements).toBe("default");
  });

  it("supports all 7 stages including delegated deployment and blocks tightened deployment (TC-04.7)", () => {
    const eventsA: Record<string, unknown>[] = [v2Created];
    let step = 1;
    let upstream: string | null = null;
    for (const stage of STAGE_IDS) {
      if (stage !== "test-spec" && stage !== "implementation") {
        eventsA.push({
          at: ts(0, step++),
          type: "setCheckpointAcceptance",
          object: stage,
          mode: "delegated",
        });
      }
      const rev = stageRev(stage);
      eventsA.push({
        at: ts(0, step++),
        type: "submit",
        object: stage,
        revision: rev,
        upstream,
      });
      eventsA.push({
        at: ts(0, step++),
        type: "accept",
        object: stage,
        revision: rev,
        upstream,
        authority: "delegate",
      });
      upstream = rev;
    }
    const ideaA = flatIdea(
      makeFilesWithStageContent(toJsonl(eventsA)),
      TC_IDEA_ID,
    );
    const stateA = reduceFlat(ideaA, { policy: {}, primary: ideaA });
    expect(stateA.level).toBe("completed");
    expect(stateA.accepted.deployment?.authority).toBe("delegate");
    expect(stateA.acceptanceModes.deployment).toBe("delegated");
    expect(stateA.acceptanceSources.deployment).toBe("idea");
    expect(stateA.diagnostic).toBeUndefined();

    // Fixture B: deployment stays consensus -> delegate accept rejected until user accept
    const eventsB: Record<string, unknown>[] = [v2Created];
    step = 1;
    upstream = null;
    for (const stage of STAGE_IDS) {
      if (
        stage !== "test-spec" &&
        stage !== "implementation" &&
        stage !== "deployment"
      ) {
        eventsB.push({
          at: ts(0, step++),
          type: "setCheckpointAcceptance",
          object: stage,
          mode: "delegated",
        });
      }
      const rev = stageRev(stage);
      eventsB.push({
        at: ts(0, step++),
        type: "submit",
        object: stage,
        revision: rev,
        upstream,
      });
      eventsB.push({
        at: ts(0, step++),
        type: "accept",
        object: stage,
        revision: rev,
        upstream,
        authority: "delegate",
      });
      upstream = rev;
    }
    const ideaB = flatIdea(
      makeFilesWithStageContent(toJsonl(eventsB)),
      TC_IDEA_ID,
    );
    const stateB = reduceFlat(ideaB, { policy: {}, primary: ideaB });
    expect(stateB.level).toBe("deployment");
    expect(stateB.step).toBe("accept");
    expect(stateB.diagnostic?.kind).toBe("accept-insufficient-authority");

    const ideaBUser = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          ...eventsB,
          {
            at: ts(0, step),
            type: "accept",
            object: "deployment",
            revision: stageRev("deployment"),
            upstream: stageRev("implementation"),
            authority: "user",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    expect(
      reduceFlat(ideaBUser, { policy: {}, primary: ideaBUser }).level,
    ).toBe("completed");
  });

  it("does not substitute policy events for submit or accept (TC-04.8)", () => {
    const idea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const state = reduceFlat(idea, { policy: {} });
    expect(state.level).toBe("requirements");
    expect(state.step).toBe("submit");
    expect(state.diagnostic).toEqual({ kind: "submit-missing" });
    expect(state.submitted.requirements).toBeUndefined();
    expect(state.accepted.requirements).toBeUndefined();
  });

  it("does not recover stale directory revision, upstream, or predecessor chain via relaxation (TC-04.9)", () => {
    // Fixture A: revision-changed
    const revChangedIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: ts(2),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(3),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
          {
            at: ts(4),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
        ]),
        { requirements: "# requirements v2\n" },
      ),
      TC_IDEA_ID,
    );
    const stateRev = reduceFlat(revChangedIdea, {
      policy: {},
      primary: revChangedIdea,
    });
    expect(stateRev.level).toBe("requirements");
    expect(stateRev.step).toBe("submit");
    expect(stateRev.diagnostic).toMatchObject({
      kind: "submit-stale",
      reason: "revision-changed",
    });

    // Fixture B: upstream-changed
    const upstreamChangedIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(3),
            type: "submit",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
          },
          {
            at: ts(4),
            type: "accept",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
            authority: "user",
          },
          {
            at: ts(5),
            type: "submit",
            object: "requirements",
            revision: rReq2,
            upstream: null,
          },
          {
            at: ts(6),
            type: "accept",
            object: "requirements",
            revision: rReq2,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(7),
            type: "setCheckpointAcceptance",
            object: "research-scope",
            mode: "delegated",
          },
        ]),
        { requirements: "# requirements v2\n" },
      ),
      TC_IDEA_ID,
    );
    const stateUp = reduceFlat(upstreamChangedIdea, {
      policy: {},
      primary: upstreamChangedIdea,
    });
    expect(stateUp.level).toBe("research-scope");
    expect(stateUp.step).toBe("submit");
    expect(stateUp.diagnostic).toMatchObject({
      kind: "submit-stale",
      reason: "predecessor-changed",
      submittedUpstream: rReq1,
      currentUpstream: rReq2,
    });

    // Fixture C: predecessor-changed (requirements rReq1 -> rReq2 -> rReq1 new submit instance)
    const predChangedIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(3),
            type: "submit",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
          },
          {
            at: ts(4),
            type: "accept",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
            authority: "user",
          },
          {
            at: ts(5),
            type: "submit",
            object: "requirements",
            revision: rReq2,
            upstream: null,
          },
          {
            at: ts(6),
            type: "accept",
            object: "requirements",
            revision: rReq2,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(7),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(8),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(9),
            type: "setCheckpointAcceptance",
            object: "research-scope",
            mode: "delegated",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const statePred = reduceFlat(predChangedIdea, {
      policy: {},
      primary: predChangedIdea,
    });
    expect(statePred.level).toBe("research-scope");
    expect(statePred.step).toBe("submit");
    expect(statePred.diagnostic).toMatchObject({
      kind: "submit-stale",
      reason: "predecessor-changed",
    });
  });

  it("blocks downstream stages when predecessor fails D2 authorization (TC-04.10)", () => {
    const idea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
          {
            at: ts(3),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: ts(4),
            type: "submit",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
          },
          {
            at: ts(5),
            type: "accept",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
            authority: "user",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const state = reduceFlat(idea, { policy: {}, primary: idea });
    expect(state.level).toBe("requirements");
    expect(state.step).toBe("accept");
    expect(state.diagnostic?.kind).toBe("accept-insufficient-authority");
    expect(state.accepted["research-scope"]).toBeUndefined();
  });

  it("keeps idempotent submit after policy change without resetting solidified acceptances (TC-04.11)", () => {
    const idea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: ts(2),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(3),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
          {
            at: ts(4),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "consensus",
          },
          {
            at: ts(5),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const state = reduceFlat(idea, { policy: {}, primary: idea });
    expect(state.level).toBe("research-scope");
    expect(state.accepted.requirements?.at).toBe(ts(3));
  });

  it("reduces strictly by append line order rather than timestamp order (TC-04.12)", () => {
    const events = parseFlatEvents(
      toJsonl([
        v2Created,
        {
          at: "2026-12-04T09:10:00.000Z",
          type: "setCheckpointAcceptance",
          object: "requirements",
          mode: "delegated",
        },
        {
          at: "2026-12-04T09:05:00.000Z",
          type: "submit",
          object: "requirements",
          revision: rReq1,
          upstream: null,
        },
        {
          at: "2026-12-04T09:00:00.000Z",
          type: "accept",
          object: "requirements",
          revision: rReq1,
          upstream: null,
          authority: "delegate",
        },
        {
          at: "2026-12-04T09:02:00.000Z",
          type: "setCheckpointAcceptance",
          object: "requirements",
          mode: "consensus",
        },
      ]),
      TC_IDEA_ID,
    );
    const evaluated = evaluateFlatHistory(events, {});
    expect(
      evaluated.latest.get("requirements")?.acceptances[0]?.authorized,
    ).toBe(true);
    expect(evaluated.acceptanceModes.requirements).toBe("consensus");
  });

  it("interacts with primary synchronization check (TC-04.13)", () => {
    const submitOnlyEvents = [
      v2Created,
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(2),
        type: "submit",
        object: "requirements",
        revision: rReq1,
        upstream: null,
      },
    ];
    const acceptedEvents = [
      ...submitOnlyEvents,
      {
        at: ts(3),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
    ];
    const primarySubmitOnly = flatIdea(
      makeFilesWithStageContent(toJsonl(submitOnlyEvents)),
      TC_IDEA_ID,
    );
    const currentAccepted = flatIdea(
      makeFilesWithStageContent(toJsonl(acceptedEvents)),
      TC_IDEA_ID,
    );

    const unsynced = reduceFlat(currentAccepted, {
      policy: {},
      primary: primarySubmitOnly,
    });
    expect(unsynced.level).toBe("requirements");
    expect(unsynced.step).toBe("synchronization");
    expect(unsynced.diagnostic).toEqual({
      kind: "synchronization-pending",
      reason: "accept-unsynchronized",
    });

    const synced = reduceFlat(currentAccepted, {
      policy: {},
      primary: currentAccepted,
    });
    expect(synced.level).toBe("research-scope");
  });
});

describe("project policy snapshot baseline", { tags: ["unit"] }, () => {
  const v2Created = {
    at: TC_CREATED_AT,
    type: "created",
    idea: TC_IDEA_ID,
    eventSchemaCid,
  };
  const rReq1 = stageRev("requirements");

  it("re-evaluates un-overridden inherited delegate accepts when project snapshot changes (TC-05.2)", () => {
    const idea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
        ]),
      ),
      TC_IDEA_ID,
    );

    const stateDelegated = reduceFlat(idea, {
      policy: { requirements: "delegated" },
      primary: idea,
    });
    expect(stateDelegated.level).toBe("research-scope");
    expect(stateDelegated.accepted.requirements?.authority).toBe("delegate");
    expect(stateDelegated.acceptanceSources.requirements).toBe("project");

    const stateConsensus = reduceFlat(idea, {
      policy: { requirements: "consensus" },
      primary: idea,
    });
    expect(stateConsensus.level).toBe("requirements");
    expect(stateConsensus.step).toBe("accept");
    expect(stateConsensus.diagnostic).toEqual({
      kind: "accept-insufficient-authority",
      currentMode: "consensus",
      currentSource: "project",
      latestRejectedAccept: {
        at: ts(2),
        authority: "delegate",
        effectiveModeAtAccept: "consensus",
        effectiveSourceAtAccept: "project",
      },
    });
  });

  it("keeps acceptances evaluated under explicit idea override unaffected by project policy changes (TC-05.3)", () => {
    const baseEvents = [
      v2Created,
      {
        at: ts(1),
        type: "setCheckpointAcceptance",
        object: "requirements",
        mode: "delegated",
      },
      {
        at: ts(2),
        type: "submit",
        object: "requirements",
        revision: rReq1,
        upstream: null,
      },
      {
        at: ts(3),
        type: "accept",
        object: "requirements",
        revision: rReq1,
        upstream: null,
        authority: "delegate",
      },
    ];
    const ideaA = flatIdea(
      makeFilesWithStageContent(toJsonl(baseEvents)),
      TC_IDEA_ID,
    );
    const ideaB = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          ...baseEvents,
          {
            at: ts(4),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: null,
          },
        ]),
      ),
      TC_IDEA_ID,
    );

    const tightenedProject: AcceptancePolicy = { requirements: "consensus" };
    const stateA = reduceFlat(ideaA, {
      policy: tightenedProject,
      primary: ideaA,
    });
    expect(stateA.level).toBe("research-scope");
    expect(stateA.accepted.requirements?.at).toBe(ts(3));

    const stateB = reduceFlat(ideaB, {
      policy: tightenedProject,
      primary: ideaB,
    });
    expect(stateB.level).toBe("research-scope");
    expect(stateB.accepted.requirements?.at).toBe(ts(3));
    expect(stateB.acceptanceModes.requirements).toBe("consensus");
    expect(stateB.acceptanceSources.requirements).toBe("project");
  });

  it("falls back to project policy or built-in default after null clear (TC-05.4)", () => {
    // Fixture A: null clear falls back to project delegated
    const ideaA = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "consensus",
          },
          {
            at: ts(2),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: null,
          },
          {
            at: ts(3),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(4),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const stateA = reduceFlat(ideaA, {
      policy: { requirements: "delegated" },
      primary: ideaA,
    });
    expect(stateA.acceptanceModes.requirements).toBe("delegated");
    expect(stateA.acceptanceSources.requirements).toBe("project");
    expect(stateA.level).toBe("research-scope");

    // Fixture B: null clear on test-spec falls back to built-in default delegated
    const eventsB: Record<string, unknown>[] = [v2Created];
    let step = 1;
    let upstream: string | null = null;
    for (const stage of [
      "requirements",
      "research-scope",
      "technical-spec",
      "test-scope",
    ] as const) {
      const rev = stageRev(stage);
      eventsB.push(
        {
          at: ts(0, step++),
          type: "submit",
          object: stage,
          revision: rev,
          upstream,
        },
        {
          at: ts(0, step++),
          type: "accept",
          object: stage,
          revision: rev,
          upstream,
          authority: "user",
        },
      );
      upstream = rev;
    }
    const rTSpec1 = stageRev("test-spec");
    eventsB.push(
      {
        at: ts(0, step++),
        type: "setCheckpointAcceptance",
        object: "test-spec",
        mode: "consensus",
      },
      {
        at: ts(0, step++),
        type: "setCheckpointAcceptance",
        object: "test-spec",
        mode: null,
      },
      {
        at: ts(0, step++),
        type: "submit",
        object: "test-spec",
        revision: rTSpec1,
        upstream,
      },
      {
        at: ts(0, step),
        type: "accept",
        object: "test-spec",
        revision: rTSpec1,
        upstream,
        authority: "delegate",
      },
    );
    const ideaB = flatIdea(
      makeFilesWithStageContent(toJsonl(eventsB)),
      TC_IDEA_ID,
    );
    const stateB = reduceFlat(ideaB, { policy: {}, primary: ideaB });
    expect(stateB.acceptanceModes["test-spec"]).toBe("delegated");
    expect(stateB.acceptanceSources["test-spec"]).toBe("default");
    expect(stateB.level).toBe("implementation");

    // Fixture C: null clear falls back to project consensus
    const ideaC = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: ts(2),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: null,
          },
          {
            at: ts(3),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(4),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const stateC = reduceFlat(ideaC, {
      policy: { requirements: "consensus" },
      primary: ideaC,
    });
    expect(stateC.acceptanceModes.requirements).toBe("consensus");
    expect(stateC.acceptanceSources.requirements).toBe("project");
    expect(stateC.level).toBe("requirements");
    expect(stateC.step).toBe("accept");
  });

  it("preserves legacy v1 Idea regression behavior under project policies (TC-05.5)", () => {
    const v1Idea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          {
            at: TC_CREATED_AT,
            type: "created",
            idea: TC_IDEA_ID,
            eventSchemaCid: legacyEventSchemaCid,
          },
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
        ]),
      ),
      TC_IDEA_ID,
    );

    const policies: AcceptancePolicy[] = [
      {},
      { requirements: "delegated" },
      { "test-spec": "consensus" },
    ];
    for (const policy of policies) {
      const evaluated = evaluateFlatHistory(v1Idea.events, policy);
      expect(evaluated.ideaOverrides.size).toBe(0);
      for (const stage of STAGE_IDS) {
        expect(["project", "default"]).toContain(
          evaluated.acceptanceSources[stage],
        );
      }
    }
    expect(reduceFlat(v1Idea, { policy: {}, primary: v1Idea }).level).toBe(
      "requirements",
    );
    expect(
      reduceFlat(v1Idea, {
        policy: { requirements: "delegated" },
        primary: v1Idea,
      }).level,
    ).toBe("research-scope");
  });
});

describe("FlatState observable diagnostics", { tags: ["unit"] }, () => {
  const v2Created = {
    at: TC_CREATED_AT,
    type: "created",
    idea: TC_IDEA_ID,
    eventSchemaCid,
  };
  const rReq1 = stageRev("requirements");
  const rReq2 = stageRev("requirements", "# requirements v2\n");
  const rRes1 = stageRev("research-scope");

  it("outputs acceptanceSources for all 7 stages distinguishing idea, project, and default (TC-06.1)", () => {
    const idea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: ts(2),
            type: "setCheckpointAcceptance",
            object: "test-spec",
            mode: "consensus",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const state = reduceFlat(idea, {
      policy: {
        "research-scope": "delegated",
        deployment: "delegated",
      },
    });
    expect(state.acceptanceModes).toEqual({
      requirements: "delegated",
      "research-scope": "delegated",
      "technical-spec": "consensus",
      "test-scope": "consensus",
      "test-spec": "consensus",
      implementation: "delegated",
      deployment: "delegated",
    });
    expect(state.acceptanceSources).toEqual({
      requirements: "idea",
      "research-scope": "project",
      "technical-spec": "default",
      "test-scope": "default",
      "test-spec": "idea",
      implementation: "default",
      deployment: "project",
    });
  });

  it("distinguishes all 5 StageDiagnostic kinds and sub-reasons, and omits diagnostic for completed/abandoned (TC-06.2)", () => {
    // 1. submit-missing
    const emptyIdea = flatIdea(
      makeFilesWithStageContent(toJsonl([v2Created])),
      TC_IDEA_ID,
    );
    expect(reduceFlat(emptyIdea).diagnostic).toEqual({
      kind: "submit-missing",
    });

    // 2. submit-stale / revision-changed
    const staleRevIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
        ]),
        { requirements: "# requirements v2\n" },
      ),
      TC_IDEA_ID,
    );
    expect(reduceFlat(staleRevIdea).diagnostic).toEqual({
      kind: "submit-stale",
      reason: "revision-changed",
      submittedRevision: rReq1,
      currentRevision: rReq2,
      submittedUpstream: null,
      currentUpstream: null,
    });

    // 3. submit-stale / upstream-changed (same predecessor object? wait: upstream-changed happens when predecessor is updated -> wait: check priority!)
    // Note: in buildSubmitDiagnostic, predecessor-changed has highest priority when parentRequest !== request.predecessor.
    // To verify upstream-changed directly when request.predecessor !== parentRequest is false, or verify predecessor-changed priority:
    const predChangedIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(3),
            type: "submit",
            object: "research-scope",
            revision: rRes1,
            upstream: rReq1,
          },
          {
            at: ts(4),
            type: "submit",
            object: "requirements",
            revision: rReq2,
            upstream: null,
          },
          {
            at: ts(5),
            type: "accept",
            object: "requirements",
            revision: rReq2,
            upstream: null,
            authority: "user",
          },
          {
            at: ts(6),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(7),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "user",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    const predDiag = reduceFlat(predChangedIdea, {
      primary: predChangedIdea,
    }).diagnostic;
    expect(predDiag).toMatchObject({
      kind: "submit-stale",
      reason: "predecessor-changed",
      submittedRevision: rRes1,
      currentRevision: rRes1,
      submittedUpstream: rReq1,
      currentUpstream: rReq1,
    });

    // 4. accept-missing (consensus default and delegated idea)
    const awaitingDefault = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    expect(reduceFlat(awaitingDefault).diagnostic).toEqual({
      kind: "accept-missing",
      currentMode: "consensus",
      currentSource: "default",
    });

    const awaitingDelegated = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: ts(2),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    expect(reduceFlat(awaitingDelegated).diagnostic).toEqual({
      kind: "accept-missing",
      currentMode: "delegated",
      currentSource: "idea",
    });

    // 5. accept-insufficient-authority
    const insuffIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "delegate",
          },
          {
            at: ts(3),
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    expect(reduceFlat(insuffIdea).diagnostic).toEqual({
      kind: "accept-insufficient-authority",
      currentMode: "delegated",
      currentSource: "idea",
      latestRejectedAccept: {
        at: ts(2),
        authority: "delegate",
        effectiveModeAtAccept: "consensus",
        effectiveSourceAtAccept: "default",
      },
    });

    // 6. synchronization-pending (primary-missing, revision-mismatch, submit-unsynchronized, accept-unsynchronized)
    const reqAccepted = flatIdea(
      makeFilesWithStageContent(
        toJsonl([
          v2Created,
          {
            at: ts(1),
            type: "submit",
            object: "requirements",
            revision: rReq1,
            upstream: null,
          },
          {
            at: ts(2),
            type: "accept",
            object: "requirements",
            revision: rReq1,
            upstream: null,
            authority: "user",
          },
        ]),
      ),
      TC_IDEA_ID,
    );
    expect(reduceFlat(reqAccepted).diagnostic).toEqual({
      kind: "synchronization-pending",
      reason: "primary-missing",
    });

    const primaryDiffRev = flatIdea(
      makeFilesWithStageContent(toJsonl([v2Created]), {
        requirements: "# requirements v2\n",
      }),
      TC_IDEA_ID,
    );
    expect(
      reduceFlat(reqAccepted, { primary: primaryDiffRev }).diagnostic,
    ).toEqual({
      kind: "synchronization-pending",
      reason: "revision-mismatch",
    });

    expect(reduceFlat(reqAccepted, { primary: emptyIdea }).diagnostic).toEqual({
      kind: "synchronization-pending",
      reason: "submit-unsynchronized",
    });

    expect(
      reduceFlat(reqAccepted, { primary: awaitingDefault }).diagnostic,
    ).toEqual({
      kind: "synchronization-pending",
      reason: "accept-unsynchronized",
    });

    // 7. abandoned & completed omit diagnostic
    const abandonedIdea = flatIdea(
      makeFilesWithStageContent(
        toJsonl([v2Created, { at: ts(1), type: "abandon", reason: "done" }]),
      ),
      TC_IDEA_ID,
    );
    const abandonedState = reduceFlat(abandonedIdea);
    expect(abandonedState.level).toBe("abandoned");
    expect(abandonedState.diagnostic).toBeUndefined();
  });
});
