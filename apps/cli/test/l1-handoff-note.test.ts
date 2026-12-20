import { describe, expect, it } from "vitest";
import {
  HandoffNoteError,
  L1HandoffNoteService,
} from "../src/l1-handoff-note.js";
import { L1Store } from "../src/l1-store.js";

describe(
  "l1-handoff-note version CAS, idempotency, and append-only history",
  { tags: ["unit"] },
  () => {
    it("supports get/set/clear/history independent of App online state", () => {
      let tick = 0;
      const store = new L1Store(":memory:", {
        now: () => `2026-12-20T01:00:${String(tick++).padStart(2, "0")}.000Z`,
      });
      try {
        // Activity exists with processState='absent' (App is completely offline)
        store.createActivity({
          activityId: "act-offline",
          appCid: "bafyapp1",
          processState: "absent",
          lifecycle: "stopped",
        });

        const notes = new L1HandoffNoteService(store);
        const initial = notes.get("act-offline");
        expect(initial).toEqual({
          activityId: "act-offline",
          version: 0,
          text: null,
          author: null,
          operationId: null,
          updatedAt: null,
        });
        expect(notes.history("act-offline")).toEqual([]);

        // v0 -> v1
        const r1 = notes.set(
          "act-offline",
          0,
          "Drafting section 1",
          "op-1",
          "agent-a",
        );
        expect(r1.idempotentReplay).toBe(false);
        expect(r1.note.version).toBe(1);
        expect(r1.note.text).toBe("Drafting section 1");
        expect(r1.note.author).toBe("agent-a");

        // v1 -> v2
        const r2 = notes.set(
          "act-offline",
          1,
          "Ready for review",
          "op-2",
          "agent-b",
        );
        expect(r2.note.version).toBe(2);
        expect(notes.get("act-offline").text).toBe("Ready for review");

        // v2 -> v3 clear (appends null entry, preserves history)
        const r3 = notes.set("act-offline", 2, null, "op-3", "agent-a");
        expect(r3.note.version).toBe(3);
        expect(r3.note.text).toBeNull();
        expect(notes.get("act-offline").version).toBe(3);
        expect(notes.get("act-offline").text).toBeNull();

        const hist = notes.history("act-offline");
        expect(hist.map((e) => [e.version, e.text, e.author])).toEqual([
          [1, "Drafting section 1", "agent-a"],
          [2, "Ready for review", "agent-b"],
          [3, null, "agent-a"],
        ]);
      } finally {
        store.close();
      }
    });

    it("enforces optimistic version CAS (note_conflict) and operationId idempotency", () => {
      const store = new L1Store(":memory:");
      try {
        store.createActivity({ activityId: "act-cas", appCid: "bafyapp1" });
        const notes = new L1HandoffNoteService(store);

        const first = notes.set("act-cas", 0, "v1 text", "op-same", "alice");
        expect(first.note.version).toBe(1);

        notes.set("act-cas", 1, "v2 text", "op-2", "bob");

        // Idempotent replay with exact same payload returns original v1 result
        const replay = notes.set("act-cas", 0, "v1 text", "op-same", "alice");
        expect(replay.idempotentReplay).toBe(true);
        expect(replay.note.version).toBe(1);
        expect(replay.note.text).toBe("v1 text");

        // Same operationId with different text is rejected
        try {
          notes.set("act-cas", 2, "mutated text", "op-same", "alice");
          expect.unreachable("expected idempotency_conflict");
        } catch (err) {
          expect(err).toBeInstanceOf(HandoffNoteError);
          expect((err as HandoffNoteError).code).toBe("idempotency_conflict");
        }

        // Stale expectedVersion returns note_conflict with currentVersion & currentText
        try {
          notes.set("act-cas", 1, "stale write", "op-3", "charlie");
          expect.unreachable("expected note_conflict");
        } catch (err) {
          expect(err).toBeInstanceOf(HandoffNoteError);
          const noteErr = err as HandoffNoteError;
          expect(noteErr.code).toBe("note_conflict");
          expect(noteErr.details).toEqual({
            currentVersion: 2,
            currentText: "v2 text",
          });
        }
      } finally {
        store.close();
      }
    });

    it("validates inputs and missing activity error paths", () => {
      const store = new L1Store(":memory:");
      try {
        const notes = new L1HandoffNoteService(store);

        expect(() => notes.get("  ")).toThrow(HandoffNoteError);
        expect(() => notes.get("missing-act")).toThrow(/not found/);
        expect(() => notes.history("  ")).toThrow(HandoffNoteError);
        expect(() => notes.history("missing-act")).toThrow(/not found/);
        expect(() => notes.set("", 0, "x", "op")).toThrow(HandoffNoteError);
        expect(() => notes.set("a", 0, "x", "  ")).toThrow(HandoffNoteError);
        expect(() => notes.set("a", -1, "x", "op")).toThrow(HandoffNoteError);
        expect(() => notes.set("missing-act", 0, "x", "op")).toThrow(
          /not found/,
        );

        // Blank author falls back to "user"
        store.createActivity({ activityId: "act-def", appCid: "bafyapp1" });
        // Conflict on an activity with no notes yet (currentVersion=0, currentText=null)
        try {
          notes.set("act-def", 1, "wrong-first", "op-bad-first");
          expect.unreachable("expected note_conflict");
        } catch (err) {
          expect((err as HandoffNoteError).details).toEqual({
            currentVersion: 0,
            currentText: null,
          });
        }
        const defAuthor = notes.set("act-def", 0, "hello", "op-def", "   ");
        expect(defAuthor.note.author).toBe("user");
      } finally {
        store.close();
      }
    });
  },
);
