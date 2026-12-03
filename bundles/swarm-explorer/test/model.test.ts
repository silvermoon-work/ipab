import { describe, expect, it } from "vitest";
import {
  categoryFor,
  parseCurrent,
  parseInspection,
  parseSnapshot,
  parseDirectory,
  directoryPath,
  record,
  text,
} from "../src/shared/model.js";
import { cid, snapshot } from "./data.js";

describe("flat Name presentation", { tags: ["unit"] }, () => {
  it("validates directory listings and rejects unsafe paths, duplicates and over-budget responses", () => {
    const listing = {
      path: "docs",
      cid,
      entries: [{ name: "notes.md", cid, kind: "file" }],
    };
    expect(parseDirectory(listing)).toEqual(listing);
    for (const path of [
      "../docs",
      "/docs",
      "docs//note",
      "docs\\note",
      "docs/\u0000",
    ]) {
      expect(() => directoryPath(path)).toThrow("safe relative");
    }
    expect(() => directoryPath(Array<string>(65).fill("a").join("/"))).toThrow(
      "64 levels",
    );
    for (const entries of [
      null,
      Array<unknown>(1001).fill({}),
      [listing.entries[0], listing.entries[0]],
      [{ name: "", cid, kind: "file" }],
      [{ name: "docs/notes", cid, kind: "file" }],
      [{ name: "notes", cid, kind: "other" }],
      [
        {
          name: "notes",
          cid: "QmYwAPJzv5CZsnAzt8auVZRnGiV1gJQZmDNo9LmNuG4nGk",
          kind: "file",
        },
      ],
    ]) {
      expect(() => parseDirectory({ ...listing, entries })).toThrow();
    }
    const v7 = {
      ...snapshot,
      state: {
        v: 7,
        configUrl: snapshot.state.configUrl,
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "skills",
        names: { docs: cid },
      },
      directory: listing,
    };
    expect(parseSnapshot(v7).directory).toEqual(listing);
    expect(() =>
      parseSnapshot({ ...v7, state: { ...v7.state, names: { docs: 42 } } }),
    ).toThrow();
    expect(parseCurrent({ stateCid: cid, owner: "owner" })).not.toHaveProperty(
      "publicationCid",
    );
  });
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
    const v7Snapshot = {
      cid,
      state: {
        v: 7 as const,
        configUrl: snapshot.state.configUrl!,
        templatePath: "ipab/template",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: { "docs/note": cid },
      },
      canInspect: true,
      canCheck: true,
    };
    expect(parseSnapshot(v7Snapshot)).toEqual(v7Snapshot);
    expect(() =>
      parseSnapshot({
        ...v7Snapshot,
        state: { ...v7Snapshot.state, names: { "docs/note": "not-cid" } },
      }),
    ).toThrow();
    expect(() =>
      parseSnapshot({
        ...v7Snapshot,
        state: { ...v7Snapshot.state, names: { "docs/note": 123 } },
      }),
    ).toThrow("canonical CIDs");
    for (const value of [null, [], 1]) expect(() => record(value)).toThrow();
    expect(() => text("too long", 1)).toThrow();
    expect(() => text(null)).toThrow();
  });
});
