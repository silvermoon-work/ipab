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
  directoryTree,
  eventSchemaBytes,
  eventSchemaCid,
  flatFacts,
  flatHistory,
  flatIdea,
  parseFlatEvents,
  reduceFlat,
  type FlatEvent,
} from "../src/flat.js";
import { gitEnvironment, withGitContext } from "../src/git-context.js";
import { failure, nativeCode } from "../src/prerequisites.js";
import { observedIdeaState, verifyIdeaHistory } from "../src/repository.js";
import { isStageId, STAGE_IDS } from "../src/types.js";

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
