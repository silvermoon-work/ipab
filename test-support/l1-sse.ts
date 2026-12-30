export interface StrictSseFrame {
  readonly id: string;
  readonly event: string;
  readonly data: unknown;
}

const CURSOR_RE =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:(0|[1-9]\d{0,19})$/;
const CID_RE = /^b[a-z2-7]+$/;

export class StrictSseAbiParser {
  private readonly decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });
  private lineBuffer = "";
  private currentId: string | null = null;
  private currentEvent: string | null = null;
  private dataLines: string[] = [];

  constructor(private readonly parseJson: (text: string) => unknown) {}

  push(chunk: Uint8Array): StrictSseFrame[] {
    const text = this.decoder.decode(chunk, { stream: true });
    return this.consumeText(text, false);
  }

  private consumeText(text: string, final: boolean): StrictSseFrame[] {
    const out: StrictSseFrame[] = [];
    this.lineBuffer += text;
    let idx = 0;
    while (idx < this.lineBuffer.length) {
      const lf = this.lineBuffer.indexOf("\n", idx);
      const cr = this.lineBuffer.indexOf("\r", idx);
      let end: number;
      let nextIdx: number;
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (!final && cr + 1 === this.lineBuffer.length) {
          break;
        }
        end = cr;
        nextIdx = this.lineBuffer.charCodeAt(cr + 1) === 0x0a ? cr + 2 : cr + 1;
      } else if (lf !== -1) {
        end = lf;
        nextIdx = lf + 1;
      } else {
        break;
      }
      const line = this.lineBuffer.slice(idx, end);
      idx = nextIdx;
      const ev = this.processLine(line);
      if (ev !== null) {
        out.push(ev);
      }
    }
    if (idx > 0) {
      this.lineBuffer = this.lineBuffer.slice(idx);
    }
    return out;
  }

  private processLine(line: string): StrictSseFrame | null {
    if (line === "") {
      return this.dispatchFrame();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "id") {
      if (this.currentId !== null) throw new Error("Duplicate SSE id");
      this.currentId = value;
    } else if (field === "event") {
      if (this.currentEvent !== null) throw new Error("Duplicate SSE event");
      this.currentEvent = value;
    } else if (field === "data") {
      if (this.dataLines.length > 0) throw new Error("Duplicate SSE data");
      this.dataLines.push(value);
    }
    return null;
  }

  private dispatchFrame(): StrictSseFrame | null {
    if (
      this.currentId === null &&
      this.currentEvent === null &&
      this.dataLines.length === 0
    ) {
      return null;
    }
    const id = this.currentId;
    const event = this.currentEvent;
    const dataLines = this.dataLines;
    this.currentId = null;
    this.currentEvent = null;
    this.dataLines = [];
    if (!id || !CURSOR_RE.test(id) || !event || dataLines.length !== 1) {
      throw new Error(
        "Invalid ABI SSE frame: requires valid cursor id, event, and single-line JSON data",
      );
    }
    const data = this.parseJson(dataLines[0]!);
    if (event === "content.headChanged") {
      if (
        data === null ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        Object.keys(data).length !== 2 ||
        typeof (data as { headCid?: unknown }).headCid !== "string" ||
        !CID_RE.test((data as { headCid: string }).headCid) ||
        typeof (data as { previousHead?: unknown }).previousHead !== "string" ||
        !CID_RE.test((data as { previousHead: string }).previousHead)
      ) {
        throw new Error("Invalid content.headChanged SSE payload");
      }
    }
    return { id, event, data };
  }
}
