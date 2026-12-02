import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  categoryFor,
  parseCurrent,
  parseInspection,
  parseSnapshot,
  record,
  text,
} from "../src/shared/model.js";
import { cid, snapshot } from "./data.js";

describe("flat Name presentation", { tags: ["unit"] }, () => {
  it("matches complete boundaries and deterministic longest-prefix overlaps", () => {
    const state = { ...snapshot.state, skillPath: "ipab/template/skills" };
    expect(categoryFor("ipab", state)).toBe("Content");
    expect(categoryFor("ipab/template-other/app", state)).toBe("Content");
    expect(categoryFor("ipab/template", state)).toBe("Templates");
    expect(categoryFor("ipab/template/skills/demo", state)).toBe("Skills");
    expect(categoryFor("ipab/registry/type", state)).toBe("Apps registry");
    expect(
      categoryFor("ipab/template/app", {
        ...state,
        registryPath: state.templatePath,
      }),
    ).toBe("Templates");
    expect(
      categoryFor("skills", {
        v: 5,
        names: {},
        templatePath: "templates",
        registryPath: "apps",
      }),
    ).toBe("Content");
  });
  it("validates bootstrap State and action responses", () => {
    expect(parseSnapshot(snapshot)).toEqual(snapshot);
    expect(() => parseSnapshot({ ...snapshot, canCheck: 1 })).toThrow();
    expect(() =>
      parseSnapshot({
        ...snapshot,
        state: { ...snapshot.state, names: { bad: "not-cid" } },
      }),
    ).toThrow();
    expect(
      parseInspection({
        targetCid: cid,
        cid,
        title: "",
        contentType: "application/json",
        entry: "state.json",
        schemaCid: cid,
      }).cid,
    ).toBe(cid);
    expect(
      parseCurrent({ stateCid: cid, publicationCid: cid, owner: "owner" })
        .stateCid,
    ).toBe(cid);
    expect(parseCurrent({ stateCid: cid, owner: "owner" })).toEqual({
      stateCid: cid,
      owner: "owner",
    });
    expect(() => parseSnapshot({ ...snapshot, canInspect: "yes" })).toThrow();
    for (const value of [null, [], 1]) expect(() => record(value)).toThrow();
    expect(() => text("too long", 1)).toThrow();
    expect(() => text(null)).toThrow();
  });
  it("validates v7 root State snapshots and rejects invalid Names", async () => {
    const v7State = {
      v: 7 as const,
      configUrl: snapshot.state.configUrl!,
      templatePath: "ipab/template",
      registryPath: "ipab/registry",
      skillPath: "ipab/skills",
      names: { "docs/note": cid },
    };
    const v7Snapshot = { ...snapshot, state: v7State };
    expect(parseSnapshot(v7Snapshot)).toEqual(v7Snapshot);
    expect(() =>
      parseSnapshot({ ...snapshot, state: { ...v7State, names: null } }),
    ).toThrow();
    expect(() =>
      parseSnapshot({
        ...snapshot,
        state: { ...v7State, names: { "/invalid": cid } },
      }),
    ).toThrow();
    expect(() =>
      parseSnapshot({
        ...snapshot,
        state: { ...v7State, names: { "docs/note": 123 } },
      }),
    ).toThrow("canonical CIDs");
    const v0 = CID.createV0(await sha256.digest(new Uint8Array())).toString();
    expect(() =>
      parseSnapshot({
        ...snapshot,
        state: { ...v7State, names: { "docs/note": v0 } },
      }),
    ).toThrow("canonical CIDs");
  });
});
