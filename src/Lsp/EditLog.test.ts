import { expect, test } from "bun:test";
import { EditLog, LineTable } from "./EditLog";

/** A deterministic random number generator (Park-Miller). */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 16_807) % 2_147_483_647;
    return (state - 1) / 2_147_483_646;
  };
  // Small seeds start near zero: let them spread first.
  for (let i = 0; i < 8; i++) {
    next();
  }
  return () => {
    state = (state * 16_807) % 2_147_483_647;
    return (state - 1) / 2_147_483_646;
  };
}

// Every character of the first text is unique, so where it went is known:
// mapping an offset across the edits must land on the same character, or on
// nothing exactly when that character was replaced.
test("offsets map to the same character across random edits, both ways", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rand = random(seed);
    const original = Array.from({ length: 40 }, (_, i) =>
      String.fromCharCode(0x4e_00 + i)
    ).join("");
    let text = original;
    const log = new EditLog(1);
    const edits = 1 + Math.floor(rand() * 6);
    for (let v = 2; v < 2 + edits; v++) {
      const offset = Math.floor(rand() * (text.length + 1));
      const deleted = Math.floor(
        rand() * Math.min(5, text.length - offset + 1)
      );
      const inserted = "x".repeat(Math.floor(rand() * 4));
      text = text.slice(0, offset) + inserted + text.slice(offset + deleted);
      log.record({
        version: v,
        offset: offset,
        deleted: deleted,
        inserted: inserted.length,
      });
    }
    for (let o = 0; o < original.length; o++) {
      const now = log.fromVersion(o, 1);
      const survived = text.indexOf(original[o]);
      if (survived < 0) {
        expect(now).toBeNull();
      } else {
        expect(now).toBe(survived);
        expect(log.toVersion(survived, 1)).toBe(o);
      }
    }
    for (let o = 0; o < text.length; o++) {
      const before = log.toVersion(o, 1);
      if (text[o] === "x") {
        expect(before).toBeNull();
      } else {
        expect(before).toBe(original.indexOf(text[o]));
      }
    }
  }
});

test("a log covers versions from its base on, and forgets what nobody needs", () => {
  const log = new EditLog(3);
  log.record({ version: 4, offset: 0, deleted: 0, inserted: 2 });
  log.record({ version: 5, offset: 0, deleted: 0, inserted: 1 });
  expect(log.covers(2)).toBe(false);
  expect(log.covers(3)).toBe(true);
  expect(log.fromVersion(0, 3)).toBe(3);
  log.forgetThrough(4);
  expect(log.covers(3)).toBe(false);
  expect(log.covers(4)).toBe(true);
  expect(log.fromVersion(0, 4)).toBe(1);
});

test("line table positions count UTF-16 units and lines from 0", () => {
  const lines = new LineTable("ab\nc😀d\n");
  expect(lines.positionAt(5)).toEqual({ line: 1, character: 2 });
  expect(lines.offsetAt({ line: 1, character: 3 })).toBe(6);
  expect(lines.offsetAt({ line: 1, character: 9 })).toBeNull();
  expect(lines.lineText(1)).toBe("c😀d");
  expect(lines.lineCount).toBe(3);
});
