import fs from "node:fs";

/** Separate groups ensure a question or plan cannot be paired across an unread gap. */
export interface PreviewRecords {
  groups: string[][];
  truncated: boolean;
}

/** Raw bytes per edge, independent of the transcript's size. */
const EDGE_BYTES = 512 * 1024;
/** The extra scan is only for a single giant JSON string crossing both edges. */
const MAX_STRING_SCAN = 16 * 1024 * 1024;
export const PREVIEW_GAP = " [… excerpt omitted …] ";

function bytesAt(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (!count) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

/** Seek directly to both edges. Incomplete UTF-8 at the cut stays outside each excerpt. */
function fileEdges(fd: number, size: number, edgeBytes = EDGE_BYTES) {
  const head = bytesAt(fd, 0, size <= edgeBytes * 2 ? size : edgeBytes + 1);
  if (size <= edgeBytes * 2) return { head, tail: Buffer.alloc(0), tailOffset: size };
  const left = head.subarray(0, edgeBytes);
  let leftEnd = left.length;
  while (leftEnd > 0 && ((head[leftEnd] ?? 0) & 0xc0) === 0x80) leftEnd--;
  const offset = size - edgeBytes;
  const right = bytesAt(fd, offset, edgeBytes);
  let start = 0;
  while (start < right.length && ((right[start] ?? 0) & 0xc0) === 0x80) start++;
  return {
    head: left.subarray(0, leftEnd),
    tail: right.subarray(start),
    tailOffset: offset + start,
  };
}

interface PreviewLimits {
  edgeBytes: number;
  /** A store of one file per message/part shares this verification budget across its records. */
  remainingStringScan: number;
}

/**
 * A splice is provably within one JSON string only if the omitted bytes contain
 * no unescaped quote, line break, or control character. A successful parse of
 * the joined record alone is insufficient: it could fuse a human prompt and
 * an unrelated tool result. Bound the work even on a multi-gigabyte rollout.
 */
function omittedString(fd: number, start: number, end: number, limits?: PreviewLimits): boolean {
  const skipped = end - start;
  if (skipped > (limits?.remainingStringScan ?? MAX_STRING_SCAN)) return false;
  if (limits) limits.remainingStringScan -= skipped;
  let remainingEscape = 0;
  for (let offset = start; offset < end; offset += 64 * 1024) {
    const count = Math.min(64 * 1024, end - offset);
    const chunk = bytesAt(fd, offset, count);
    if (chunk.length !== count) return false;
    // Check escapes too: pasted paragraphs and quoted prose are often JSON-escaped.
    for (const byte of chunk) {
      if (remainingEscape === 1) {
        if (byte === 117)
          remainingEscape = 5; // 'u' introduces four hex digits.
        else if ('"\\/bfnrt'.includes(String.fromCharCode(byte))) remainingEscape = 0;
        else return false;
      } else if (remainingEscape > 1) {
        if (
          !((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102))
        )
          return false;
        remainingEscape = remainingEscape === 2 ? 0 : remainingEscape - 1;
      } else if (byte === 92) {
        remainingEscape = 1;
      } else if (byte === 34 || byte < 32 || byte === 60 || byte === 62) {
        // Never elide an extraction wrapper's opener/closer along with human text.
        return false;
      }
    }
  }
  return remainingEscape === 0;
}

export function readPreviewRecords(file: string, limits?: PreviewLimits): PreviewRecords {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const size = fs.fstatSync(fd).size;
    const { head, tail, tailOffset } = fileEdges(fd, size, limits?.edgeBytes);
    const first = head.toString("utf8").split(/\r?\n/);
    if (head.length === size) return { groups: [first], truncated: false };
    const last = tail.toString("utf8").split(/\r?\n/);
    const left = first.pop() ?? "";
    const atLineStart = bytesAt(fd, tailOffset - 1, 1)[0] === 10;
    const right = atLineStart ? "" : (last.shift() ?? "");
    // Preserve a huge individual turn, including its end and admission metadata,
    // when the two partial edges really belong to the same string in one record.
    if (
      left &&
      right &&
      !/\\(?:u[0-9a-fA-F]{0,3})?$/.test(left) &&
      omittedString(fd, head.length, tailOffset, limits)
    ) {
      const joined = left + PREVIEW_GAP + right;
      try {
        JSON.parse(joined);
        return { groups: [[...first, joined, ...last]], truncated: true };
      } catch {
        // Only complete, independently attributable records can enter the demo.
      }
    }
    return { groups: [first, last], truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

/** Human-only exported Markdown needs no JSON admission. Keep its two edges distinct. */
export function readExportEdges(file: string): { head: string; tail?: string } {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const size = fs.fstatSync(fd).size;
    const { head, tail } = fileEdges(fd, size);
    return head.length === size
      ? { head: head.toString("utf8") }
      : { head: head.toString("utf8"), tail: tail.toString("utf8") };
  } finally {
    fs.closeSync(fd);
  }
}
