// Positions across document versions.
//
// An analysis answers for the text it read. While it runs, and until the
// next one finishes, the editor keeps changing the document, so every
// position going between the editor and an analysis is carried across the
// edits in between. An edit is recorded as (offset, deleted length, inserted
// length) in the text it applied to; a position inside replaced text has no
// counterpart on the other side and maps to nothing.

export type Edit = {
  /** The document version this edit produced. */
  version: number;
  offset: number;
  deleted: number;
  inserted: number;
};

export type LineChar = { line: number; character: number };

/** Line start offsets of a text; LSP positions count UTF-16 code units. */
export class LineTable {
  readonly starts: number[] = [0];

  constructor(readonly text: string) {
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        this.starts.push(i + 1);
      }
    }
  }

  get lineCount() {
    return this.starts.length;
  }

  lineText(line: number): string {
    if (line < 0 || line >= this.starts.length) {
      return "";
    }
    const end =
      line + 1 < this.starts.length
        ? this.starts[line + 1] - 1
        : this.text.length;
    return this.text.slice(this.starts[line], end);
  }

  /** The offset of a position, or null if it is not inside the text. */
  offsetAt(position: LineChar): number | null {
    if (position.line < 0 || position.line >= this.starts.length) {
      return null;
    }
    const lineLength = this.lineText(position.line).length;
    if (position.character < 0 || position.character > lineLength) {
      return null;
    }
    return this.starts[position.line] + position.character;
  }

  positionAt(offset: number): LineChar {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (this.starts[mid] <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return { line: lo, character: offset - this.starts[lo] };
  }
}

/** The edits a document went through since its base version. */
export class EditLog {
  private edits: Edit[] = [];

  /** Every edit after this version is kept. */
  constructor(private base: number) {}

  record(edit: Edit) {
    this.edits.push(edit);
  }

  /** Forgets the edits up to and including `version`: nobody asks for it. */
  forgetThrough(version: number) {
    if (version <= this.base) {
      return;
    }
    this.edits = this.edits.filter((e) => e.version > version);
    this.base = version;
  }

  /** Can positions of `version` still be mapped? */
  covers(version: number): boolean {
    return version >= this.base;
  }

  /**
   * An offset in the current text, in the text of `version`; null when it
   * lies in text inserted since.
   */
  toVersion(offset: number, version: number): number | null {
    let o = offset;
    for (let i = this.edits.length - 1; i >= 0; i--) {
      const e = this.edits[i];
      if (e.version <= version) {
        break;
      }
      if (o < e.offset) {
        continue;
      }
      if (o < e.offset + e.inserted) {
        return null;
      }
      o = o - e.inserted + e.deleted;
    }
    return o;
  }

  /**
   * An offset in the text of `version`, in the current text; null when the
   * text it was in has been replaced since.
   */
  fromVersion(offset: number, version: number): number | null {
    let o = offset;
    for (const e of this.edits) {
      if (e.version <= version) {
        continue;
      }
      if (o < e.offset) {
        continue;
      }
      if (o < e.offset + e.deleted) {
        return null;
      }
      o = o - e.deleted + e.inserted;
    }
    return o;
  }
}
