import { inflateRawSync } from 'node:zlib';

// The words in a PDF or Word file, read out on the server so any agent can be given them (lib/attachments.ts).

/** How much of a file's text is kept: more than one message passes on (core ATTACHED_TEXT_MAX_CHARS). */
const MAX_CHARS = 400_000;
const MAX_MS = 20_000;

const tidy = (s: string) =>
  s
    .replace(/\u0000/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const started = Date.now();
  // PDF.js takes the bytes over, so it gets its own copy.
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
  try {
    const pages: string[] = [];
    let chars = 0;
    for (let p = 1; p <= pdf.numPages && chars < MAX_CHARS && Date.now() - started < MAX_MS; p++) {
      const { text } = await extractText(pdf, { pages: [p] });
      const page = tidy(text.join('\n'));
      if (!page) continue;
      pages.push(pdf.numPages > 1 ? `[Page ${p}]\n${page}` : page);
      chars += page.length;
    }
    return pages.join('\n\n').slice(0, MAX_CHARS);
  } finally {
    await pdf.loadingTask.destroy().catch(() => {});
  }
}

/** One file out of a zip archive, by its name; null when it isn't there (or is packed in a way Word never uses). */
export function fromZip(zip: Buffer, name: string, maxBytes = 60 * 1024 * 1024): Buffer | null {
  // The list of files is at the end: its marker is in the last 64 KB, after which only a comment may come.
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0 && at + 46 <= zip.length; i--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString('utf8', at + 46, at + 46 + nameLen) === name) {
      if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) return null;
      const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(from, from + packed);
      if (method === 0) return data.length <= maxBytes ? data : null;
      return method === 8 ? inflateRawSync(data, { maxOutputLength: maxBytes }) : null;
    }
    at += 46 + nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? all;
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

/** The words of a Word document's own XML: a line per paragraph, table cells apart, no deleted text or field codes. */
export function wordText(xml: string): string {
  let out = '';
  for (const m of xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>|<w:tab(?: [^>]*)?\/>|<w:(?:br|cr)(?: [^>]*)?\/>|<\/w:p>|<\/w:tc>/g)) {
    if (m[1] !== undefined) out += unescapeXml(m[1]);
    else if (m[0].startsWith('<w:tab')) out += '\t';
    else if (m[0] === '</w:tc>') out = `${out.trimEnd()}\t`;
    else out += '\n';
    if (out.length > MAX_CHARS) break;
  }
  return tidy(out).slice(0, MAX_CHARS);
}

/** The words in a PDF or .docx, or '' when there are none to read (a scan, a locked or damaged file). */
export async function documentText(bytes: Uint8Array): Promise<string> {
  try {
    // By what it is, not what it's called.
    if (Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-')) return await pdfText(bytes);
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      const xml = fromZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), 'word/document.xml');
      return xml ? wordText(xml.toString('utf8')) : '';
    }
  } catch (e) {
    console.warn('[wren] reading a document:', (e as Error).name);
  }
  return '';
}
