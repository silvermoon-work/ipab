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
  parseHubSource,
  parseHubObservation,
  parseArtifact,
  isHubPlaceholder,
} from "../src/shared/model.js";
import { cid, snapshot } from "./data.js";

describe("flat Name presentation", { tags: ["unit"] }, () => {
  it("validates Hub discovery metadata and Artifact history without conflating placeholder Config URLs", () => {
    const source = {
      url: "http://127.0.0.1:8080/base/",
      owner: "owner",
      swarmId: "0123456789abcdef",
    };
    expect(parseHubSource(source).url).toBe("http://127.0.0.1:8080/base");
    for (const url of [
      "http://hub.example.org",
      "https://user:password@hub.example.org",
      "https://hub.example.org?x=y",
      "https://hub.example.org#fragment",
    ])
      expect(() => parseHubSource({ ...source, url })).toThrow("HTTPS");
    const observed = {
      ...source,
      seq: 1,
      authorityEpoch: 1,
      headCid: cid,
      snapshotCid: cid,
      fsRootCid: cid,
      checkedAt: "2026-12-08T00:00:00.000Z",
    };
    expect(parseHubObservation(observed)).toMatchObject({
      seq: 1,
      fsRootCid: cid,
    });
    for (const patch of [
      { seq: -1 },
      { seq: 0.1 },
      { authorityEpoch: 0 },
      { checkedAt: "invalid" },
      { headCid: "invalid" },
    ])
      expect(() => parseHubObservation({ ...observed, ...patch })).toThrow();
    const artifact = {
      value: cid,
      timestamp: observed.checkedAt,
      previous: cid,
    };
    expect(parseArtifact(artifact)).toEqual(artifact);
    expect(() => parseArtifact({ ...artifact, timestamp: "invalid" })).toThrow(
      "Artifact",
    );
    expect(() => parseArtifact({ ...artifact, unrecognized: true })).toThrow(
      "Artifact",
    );
    expect(
      isHubPlaceholder(
        "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
      ),
    ).toBe(true);
    expect(
      isHubPlaceholder(
        "https://example.invalid/v1/0000000000000000/0000000000000000",
      ),
    ).toBe(false);
    expect(isHubPlaceholder(snapshot.state.configUrl)).toBe(false);
    expect(isHubPlaceholder(undefined)).toBe(false);
  });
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
    for (const value of [null, [], 1]) expect(() => record(value)).toThrow();
    expect(() => text("too long", 1)).toThrow();
    expect(() => text(null)).toThrow();
  });
});
