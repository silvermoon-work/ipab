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
  remoteValue: NoteState | null = null;
  remoteRevision: number | null = null;

  edit(value: NoteState): void {
    this.value = { ...value };
    this.dirty = true;
  }

  receive(value: NoteState, revision: number): boolean {
    if (revision === this.revision) return false;
    if (this.dirty) {
      this.conflict = true;
      this.remoteValue = { ...value };
      this.remoteRevision = revision;
      return false;
    }
    this.value = { ...value };
    this.revision = revision;
    this.conflict = false;
    this.remoteValue = null;
    this.remoteRevision = null;
    return true;
  }

  markConflict(remoteValue: NoteState, remoteRevision: number): void {
    this.dirty = true;
    this.conflict = true;
    this.remoteValue = { ...remoteValue };
    this.remoteRevision = remoteRevision;
  }

  resolveKeepLocal(): NoteState {
    return { ...this.value };
  }

  resolveAcceptRemote(): boolean {
    if (this.remoteValue === null || this.remoteRevision === null) {
      return false;
    }
    this.accept(this.remoteValue, this.remoteRevision);
    return true;
  }

  accept(value: NoteState, revision: number): void {
    this.dirty = false;
    this.conflict = false;
    this.revision = revision;
    this.value = { ...value };
    this.remoteValue = null;
    this.remoteRevision = null;
  }
}
