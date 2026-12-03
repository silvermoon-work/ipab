import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SilvermoonError,
  isNonEmptyString,
  isRecord,
  language,
  projectConfig,
  repositoryIdentity,
  requiredText,
  safeRelative,
  text,
  yamlObject,
} from "../src/domain.js";
import { gitEnvironment, withGitContext } from "../src/git-context.js";
import { failure, nativeCode } from "../src/handlers.js";

describe(
  "silvermoon-project-check domain and git-context",
  { tags: ["unit"] },
  () => {
    it("validates primitives, text, language tags, and YAML objects", () => {
      expect(isRecord({ a: 1 })).toBe(true);
      expect(isRecord(null)).toBe(false);
      expect(isRecord([])).toBe(false);
      expect(isNonEmptyString("ok")).toBe(true);
      expect(isNonEmptyString("   ")).toBe(false);
      expect(isNonEmptyString(123)).toBe(false);

      expect(text(new TextEncoder().encode("hello"))).toBe("hello");
      expect(() => text(new Uint8Array([0xff, 0xfe]))).toThrow(TypeError);

      expect(language("zh-CN")).toBe("zh-CN");
      expect(() => language("zh-cn")).toThrow(SilvermoonError);
      expect(() => language("invalid_locale_!")).toThrow(SilvermoonError);

      expect(yamlObject("a: 1\n")).toEqual({ a: 1 });
      expect(() => yamlObject("a: 1\na: 2\n")).toThrow(SilvermoonError);
    });

    it("parses repository identities and project configs including checkpointAcceptance", () => {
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
      expect(
        repositoryIdentity("https://gitlab.com/owner/repo"),
      ).toBeUndefined();

      const minimal = projectConfig(
        "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\n",
      );
      expect(minimal).toEqual({
        version: 2,
        primaryRepository: "owner/repo",
        primaryBranch: "main",
      });

      const full = projectConfig(
        [
          "version: 2",
          "primaryRepository: https://github.com/owner/repo.git",
          "primaryBranch: main",
          "preferredLanguage: en-US",
          "checkpointAcceptance:",
          "  requirements: consensus",
          "  technical-spec: delegated",
          "",
        ].join("\n"),
      );
      expect(full).toEqual({
        version: 2,
        primaryRepository: "owner/repo",
        primaryBranch: "main",
        preferredLanguage: "en-US",
        checkpointAcceptance: {
          requirements: "consensus",
          "technical-spec": "delegated",
        },
      });

      expect(() => projectConfig("- not-a-record\n")).toThrow(SilvermoonError);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\nextra: 1\n",
        ),
      ).toThrow(/Unknown project configuration field/);
      expect(() =>
        projectConfig(
          "version: 1\nprimaryRepository: owner/repo\nprimaryBranch: main\n",
        ),
      ).toThrow(SilvermoonError);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: https://example.com/a/b\nprimaryBranch: main\n",
        ),
      ).toThrow(/primaryRepository/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main..dev\n",
        ),
      ).toThrow(/Invalid primary branch/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\npreferredLanguage: '   '\n",
        ),
      ).toThrow(/preferredLanguage/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\ncheckpointAcceptance: invalid\n",
        ),
      ).toThrow(/checkpointAcceptance/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\ncheckpointAcceptance:\n  unknown-stage: consensus\n",
        ),
      ).toThrow(/Unknown checkpointAcceptance key/);
      expect(() =>
        projectConfig(
          "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\ncheckpointAcceptance:\n  requirements: auto\n",
        ),
      ).toThrow(/Invalid acceptance mode/);
    });

    it("validates safeRelative paths and requiredText", () => {
      expect(safeRelative(".silvermoon/config.yaml")).toBe(true);
      expect(safeRelative("a/".repeat(260))).toBe(false);
      expect(safeRelative("../escape")).toBe(false);
      expect(safeRelative("dir/./file")).toBe(false);
      expect(safeRelative("dir/file.")).toBe(false);
      expect(safeRelative("dir/file ")).toBe(false);
      expect(safeRelative("dir/CON.txt")).toBe(false);
      expect(safeRelative("dir\\file")).toBe(false);
      expect(safeRelative("dir/\x01file")).toBe(false);

      const files = new Map<string, Uint8Array>([
        ["ok.txt", new TextEncoder().encode("content")],
        ["empty.txt", new TextEncoder().encode("   \n")],
      ]);
      expect(requiredText(files, "ok.txt")).toBe("content");
      expect(() => requiredText(files, "missing.txt")).toThrow(
        /Missing or oversized/,
      );
      expect(() => requiredText(files, "empty.txt")).toThrow(
        /Empty required file/,
      );
    });

    it("handles gitContext validation, environment defaults, and handler helpers", async () => {
      const absHome = resolve(".");
      const absSock = resolve("ssh.sock");

      const envWithSock = await withGitContext(
        { userHome: absHome, path: "/usr/bin", sshAuthSock: absSock },
        () => Promise.resolve(gitEnvironment()),
      );
      expect(envWithSock.HOME).toBe(absHome);
      expect(envWithSock.USERPROFILE).toBe(absHome);
      expect(envWithSock.PATH).toBe("/usr/bin");
      expect(envWithSock.SSH_AUTH_SOCK).toBe(absSock);
      expect(envWithSock.GIT_TERMINAL_PROMPT).toBe("0");

      const envWithoutSock = await withGitContext(
        { userHome: absHome, path: "/usr/bin" },
        () => Promise.resolve(gitEnvironment()),
      );
      expect(envWithoutSock.SSH_AUTH_SOCK).toBeUndefined();

      expect(() =>
        withGitContext({ userHome: "relative/home", path: "/usr/bin" }, () =>
          Promise.resolve(gitEnvironment()),
        ),
      ).toThrow(SilvermoonError);
      expect(() =>
        withGitContext({ userHome: absHome, path: "" }, () =>
          Promise.resolve(gitEnvironment()),
        ),
      ).toThrow(SilvermoonError);
      expect(() =>
        withGitContext({ userHome: absHome, path: "/usr/bin\n" }, () =>
          Promise.resolve(gitEnvironment()),
        ),
      ).toThrow(SilvermoonError);
      expect(() =>
        withGitContext(
          { userHome: absHome, path: "/usr/bin", sshAuthSock: "relative.sock" },
          () => Promise.resolve(gitEnvironment()),
        ),
      ).toThrow(SilvermoonError);

      // Default gitEnvironment outside AsyncLocalStorage
      const savedSock = process.env.SSH_AUTH_SOCK;
      const savedPath = process.env.PATH;
      const savedSystemRoot = process.env.SystemRoot;
      const savedWinDir = process.env.WINDIR;
      try {
        process.env.SSH_AUTH_SOCK = absSock;
        const defaultEnv = gitEnvironment();
        expect(defaultEnv.SSH_AUTH_SOCK).toBe(absSock);

        delete process.env.SSH_AUTH_SOCK;
        delete process.env.SystemRoot;
        delete process.env.WINDIR;
        const noSockEnv = gitEnvironment();
        expect(noSockEnv.SSH_AUTH_SOCK).toBeUndefined();
        expect(noSockEnv.SystemRoot).toBeUndefined();
        expect(noSockEnv.WINDIR).toBeUndefined();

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

      const coded = Object.assign(new Error("boom"), { code: "ENOENT" });
      expect(nativeCode(coded)).toBe("ENOENT");
      expect(nativeCode(new Error("plain"))).toBeUndefined();
      expect(nativeCode("not-an-error")).toBeUndefined();

      expect(failure("err-code", new Error("bad"))).toEqual({
        pass: false,
        problems: [{ code: "err-code", context: { message: "bad" } }],
      });
      expect(failure("err-code", "plain string")).toEqual({
        pass: false,
        problems: [{ code: "err-code", context: { message: "plain string" } }],
      });
    });
  },
);
