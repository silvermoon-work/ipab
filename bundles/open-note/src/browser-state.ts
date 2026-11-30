export interface NoteState {
  title: string;
  text: string;
}

/** A dirty local draft is never replaced by a remote revision. */
export class NoteDraft {
  revision = -1;
  dirty = false;
  conflict = false;
  value: NoteState = { title: "", text: "" };

  edit(value: NoteState): void {
    this.value = { ...value };
    this.dirty = true;
  }

  receive(value: NoteState, revision: number): boolean {
    if (revision === this.revision) return false;
    if (this.dirty) {
      this.conflict = true;
      return false;
    }
    this.value = { ...value };
    this.revision = revision;
    this.conflict = false;
    return true;
  }

  accept(value: NoteState, revision: number): void {
    this.dirty = false;
    this.conflict = false;
    this.revision = revision;
    this.value = { ...value };
  }
}
