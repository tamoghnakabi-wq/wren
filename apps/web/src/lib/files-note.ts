// The line a message with attached files ends with in the saved text, so every model sees their names.
// The page shows the files themselves instead, so it takes the line off again: one place for both.

const NOTE = /\n\n\[Attached files: [^\n]*\]$/;

export const filesNote = (names: string[]): string => (names.length ? `\n\n[Attached files: ${names.map((n) => n.replace(/\s*[\r\n]+\s*/g, ' ')).join(', ')}]` : '');

/** A message's text as the user wrote it. File names may hold brackets ("notes [v2].pdf"). */
export const withoutFilesNote = (text: string): string => text.replace(NOTE, '');
