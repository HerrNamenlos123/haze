// Text the compiler reads is normalized: CRLF and a lone CR become LF. Source
// code is text, so a program means the same whatever line endings its file was
// written or checked out with (a Windows checkout is CRLF), and so is what
// embed.text embeds. Only data that is not text (embed.binary) keeps its bytes.
export function normalizeLineEndings(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** Where a file stops being UTF-8: its first invalid byte, 0-based column. */
export type NotTextAt = { line: number; column: number };

// A file the compiler reads as text (a source, embed.text) is UTF-8, or it is
// an error at its first invalid byte, never U+FFFD in that byte's place: the
// build would mean something other than what the file holds. `lossyText` is
// for showing such a file (the language server), never for building it. A BOM
// stays in the text, as it is in the file.
export function decodeTextFile(
  bytes: Uint8Array
): { text: string } | { notTextAt: NotTextAt; lossyText: string } {
  const at = firstInvalidUtf8(bytes);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  if (at < 0) {
    return { text: decoder.decode(bytes) };
  }
  const before = decoder.decode(bytes.subarray(0, at));
  const lineStart = before.lastIndexOf("\n") + 1;
  let line = 1;
  for (let i = 0; i < lineStart; i++) {
    if (before.charCodeAt(i) === 10) {
      line++;
    }
  }
  return {
    notTextAt: { line: line, column: [...before.slice(lineStart)].length },
    lossyText: decoder.decode(bytes),
  };
}

/** The offset of the first byte that is not part of valid UTF-8, or -1. */
function firstInvalidUtf8(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i];
    if (lead < 0x80) {
      i++;
      continue;
    }
    // The continuation count, and the range of the first continuation byte,
    // which is what rules out overlong forms, surrogates and past U+10FFFF.
    let need = 0;
    let low = 0x80;
    let high = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) {
      need = 1;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      need = 2;
      if (lead === 0xe0) {
        low = 0xa0;
      }
      if (lead === 0xed) {
        high = 0x9f;
      }
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      need = 3;
      if (lead === 0xf0) {
        low = 0x90;
      }
      if (lead === 0xf4) {
        high = 0x8f;
      }
    } else {
      return i;
    }
    for (let k = 1; k <= need; k++) {
      const next = bytes[i + k];
      const min = k === 1 ? low : 0x80;
      const max = k === 1 ? high : 0xbf;
      if (next === undefined || next < min || next > max) {
        return i;
      }
    }
    i += need + 1;
  }
  return -1;
}
