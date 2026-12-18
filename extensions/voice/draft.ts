export interface Cursor { line: number; col: number }

// The built-in Pi editor exposes a line/UTF-16-column cursor. For custom editors
// without cursor access, preserve their insertion behavior without guessing spacing.
export function spacedTranscript(transcript: string, draft: string, cursor?: Cursor): string {
  if (!cursor) return transcript;
  const lines = draft.split("\n");
  if (cursor.line < 0 || cursor.line >= lines.length || cursor.col < 0 || cursor.col > lines[cursor.line].length) return transcript;
  const offset = lines.slice(0, cursor.line).reduce((sum, line) => sum + line.length + 1, 0) + cursor.col;
  const before = draft.slice(0, offset);
  const after = draft.slice(offset);
  const prefix = before && !/[\s([{]$/.test(before) && !/^[\s,.;:!?)}\]]/.test(transcript) ? " " : "";
  const suffix = after && !/^[\s,.;:!?)}\]]/.test(after) && !/\s$/.test(transcript) ? " " : "";
  return prefix + transcript + suffix;
}
