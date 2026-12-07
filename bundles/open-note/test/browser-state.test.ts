import { describe, expect, it } from "vitest";
import { NoteDraft } from "../src/browser-state.js";

describe("browser draft synchronization (TC-18)", { tags: ["unit"] }, () => {
  it("loads shared revisions but never silently replaces a dirty local draft", () => {
    const draft = new NoteDraft();
    const original = { title: "Original", text: "one" };
    expect(draft.receive(original, 0)).toBe(true);
    expect(draft.receive(original, 0)).toBe(false);
    const local = { title: "Local", text: "draft" };
    draft.edit(local);
    expect(draft.receive({ title: "Agent", text: "two" }, 1)).toBe(false);
    expect(draft.value).toEqual(local);
    expect(draft.conflict).toBe(true);
    expect(draft.revision).toBe(0);
    expect(draft.remoteValue).toEqual({ title: "Agent", text: "two" });
    expect(draft.remoteRevision).toBe(1);
    draft.accept({ title: "Agent", text: "two" }, 1);
    expect(draft.dirty).toBe(false);
    expect(draft.conflict).toBe(false);
    expect(draft.revision).toBe(1);
    expect(draft.remoteValue).toBeNull();
    expect(draft.remoteRevision).toBeNull();
    expect(draft.receive({ title: "Agent again", text: "three" }, 2)).toBe(
      true,
    );
  });

  it("supports resolveKeepLocal and resolveAcceptRemote conflict transitions", () => {
    const draft = new NoteDraft();
    expect(draft.resolveAcceptRemote()).toBe(false);

    expect(draft.receive({ title: "T1", text: "A" }, 1)).toBe(true);
    draft.edit({ title: "T1", text: "A-local" });
    expect(draft.dirty).toBe(true);

    // Remote push arrives while local draft is dirty.
    expect(draft.receive({ title: "T1", text: "A-remote" }, 2)).toBe(false);
    expect(draft.value).toEqual({ title: "T1", text: "A-local" });
    expect(draft.dirty).toBe(true);
    expect(draft.conflict).toBe(true);
    expect(draft.remoteValue).toEqual({ title: "T1", text: "A-remote" });
    expect(draft.remoteRevision).toBe(2);

    // Branch A: keep local, then force-apply succeeds with accept(..., 3).
    const kept = draft.resolveKeepLocal();
    expect(kept).toEqual({ title: "T1", text: "A-local" });
    expect(draft.dirty).toBe(true);
    draft.accept({ title: "T1", text: "A-local" }, 3);
    expect(draft.dirty).toBe(false);
    expect(draft.conflict).toBe(false);
    expect(draft.revision).toBe(3);
    expect(draft.remoteValue).toBeNull();
    expect(draft.remoteRevision).toBeNull();

    // Branch B: markConflict (e.g. from update_note conflict response) then accept remote.
    draft.edit({ title: "T1", text: "A-local-2" });
    draft.markConflict({ title: "T1", text: "A-remote-4" }, 4);
    expect(draft.conflict).toBe(true);
    expect(draft.remoteRevision).toBe(4);
    expect(draft.resolveAcceptRemote()).toBe(true);
    expect(draft.value).toEqual({ title: "T1", text: "A-remote-4" });
    expect(draft.revision).toBe(4);
    expect(draft.dirty).toBe(false);
    expect(draft.conflict).toBe(false);
    expect(draft.remoteValue).toBeNull();
    expect(draft.remoteRevision).toBeNull();
  });
});
