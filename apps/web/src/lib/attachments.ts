import { cachedLoader, isDocumentAttachment, isTextAttachment, TEXT_FILE_MAX_BYTES, type LoadAttachment } from '@wren/core';
import { readArtifactBytes } from './blob';
import { db } from './db';
import { documentText } from './file-text';

/**
 * The words in one of an account's PDF or Word files, read out once and kept (artifact_texts); null when the file
 * itself couldn't be loaded, which is tried again next time.
 */
export async function artifactText(id: string, blobPath: string): Promise<string | null> {
  const sql = db();
  const [kept] = await sql`select text from public.artifact_texts where artifact_id = ${id}`;
  if (kept) return (kept.text as string | null) ?? '';
  const bytes = await readArtifactBytes(blobPath);
  if (!bytes) return null;
  const text = await documentText(new Uint8Array(bytes));
  await sql`insert into public.artifact_texts (artifact_id, text) values (${id}, ${text}) on conflict (artifact_id) do nothing`.catch(() => {}); // the file may have been deleted meanwhile
  return text;
}

/**
 * Reads the files attached to an account's messages so the model gets their contents (core `withAttachedText`):
 * only that account's files; text files as they are, at most 1 MB each, and the words in PDFs and Word files.
 */
export function attachmentLoader(userId: string): LoadAttachment {
  return cachedLoader(async (id) => {
    const [a] = await db()`select blob_path, name, mime, size from public.artifacts where id = ${id} and user_id = ${userId}`;
    if (!a) return null;
    const file = { name: a.name as string, mime: a.mime as string, size: Number(a.size) };
    if (isDocumentAttachment(file)) {
      const text = await artifactText(id, a.blob_path);
      return text === null ? null : new TextEncoder().encode(text);
    }
    if (!isTextAttachment(file)) return null;
    const bytes = await readArtifactBytes(a.blob_path);
    return bytes && bytes.length <= TEXT_FILE_MAX_BYTES ? new Uint8Array(bytes) : null;
  });
}
