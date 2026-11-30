import { describe, expect, it } from "vitest";
import { NoteDraft } from "../src/browser-state.js";

describe("browser draft synchronization", { tags: ["unit"] }, () => {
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
    draft.accept({ title: "Agent", text: "two" }, 1);
    expect(draft.dirty).toBe(false);
    expect(draft.conflict).toBe(false);
    expect(draft.revision).toBe(1);
    expect(draft.receive({ title: "Agent again", text: "three" }, 2)).toBe(
      true,
    );
  });
});
