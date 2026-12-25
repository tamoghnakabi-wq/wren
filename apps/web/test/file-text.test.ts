import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { documentText, fromZip, wordText } from '../src/lib/file-text';

// The words in PDFs and Word files, for the agents that are given them.

/** A small PDF with one line of text per page. */
function pdf(pages: string[]): Uint8Array {
  const objs: string[] = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  pages.forEach((t, i) => {
    const s = t ? `BT /F1 12 Tf 72 720 Td (${t}) Tj ET` : '';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const at: number[] = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

/** A zip archive, as Word writes them. */
export function zip(files: Record<string, string>, stored = false): Buffer {
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = stored ? raw : deflateRawSync(raw);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, n, data);
    dir.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...dir, end]);
}

const doc = (body: string) => `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`;
const p = (...t: string[]) => `<w:p><w:r>${t.map((x) => `<w:t xml:space="preserve">${x}</w:t>`).join('')}</w:r></w:p>`;

describe('PDFs', () => {
  it('gives each page’s words', async () => {
    expect(await documentText(pdf(['Ada Lovelace', 'Analyst since 1842']))).toBe('[Page 1]\nAda Lovelace\n\n[Page 2]\nAnalyst since 1842');
    expect(await documentText(pdf(['One page only']))).toBe('One page only');
  });

  it('gives nothing for a scan, a broken file, or something else called .pdf', async () => {
    expect(await documentText(pdf(['']))).toBe('');
    expect(await documentText(new TextEncoder().encode('%PDF-1.7 but nothing after'))).toBe('');
    expect(await documentText(new TextEncoder().encode('just some text'))).toBe('');
  });
});

describe('Word files', () => {
  it('reads paragraphs, tables, tabs and accents, but not deleted text or field codes', async () => {
    const xml = doc(
      p('Ada ', 'Lovelace') + `<w:p><w:r><w:t>R&amp;D &#233;t&#xE9;</w:t><w:tab/><w:t>1842</w:t><w:br/><w:t>London</w:t></w:r></w:p>` +
        `<w:tbl><w:tr><w:tc>${p('Skill')}</w:tc><w:tc>${p('Years')}</w:tc></w:tr></w:tbl>` +
        '<w:p><w:del><w:r><w:delText>secret</w:delText></w:r></w:del><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:tbl/><w:t>End</w:t></w:r></w:p>',
    );
    const text = await documentText(new Uint8Array(zip({ '[Content_Types].xml': '<x/>', 'word/document.xml': xml })));
    expect(text).toBe('Ada Lovelace\nR&D été 1842\nLondon\nSkill Years End');
    expect(wordText(doc(p('Stored')))).toBe('Stored');
  });

  it('finds a file stored without compression, and none in another kind of archive', async () => {
    expect(fromZip(zip({ 'a.txt': 'A', 'word/document.xml': 'B' }, true), 'word/document.xml')?.toString()).toBe('B');
    expect(await documentText(new Uint8Array(zip({ 'xl/workbook.xml': '<x/>' })))).toBe('');
    expect(fromZip(Buffer.from('PK nothing here at all, really'), 'x')).toBeNull();
  });

  it('refuses one that unpacks to far more than it should', () => {
    expect(() => fromZip(zip({ 'word/document.xml': 'x'.repeat(100_000) }), 'word/document.xml', 1000)).toThrow();
  });
});
