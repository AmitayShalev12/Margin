import { readDocxComments, readDocxText } from '../import/docx-comments';
import { docxWithComments, initialsOf } from './docx-with-comments';

/**
 * Her notes, into a copy of the student's Word file as real Word comments.
 * Checked the way Word would see it: the file is read back by the same
 * reader that reads her comments out of last year's papers.
 */

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

// -- a minimal ZIP writer, for the fixtures only -----------------------------

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** Stored entries only — compression is the parser's job, not the fixture's. */
function zip(files: Record<string, string>): ArrayBuffer {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(content);
    const sum = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // stored
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out.buffer;
}

// -- the fixtures ------------------------------------------------------------


/** A student's file the way Word writes one: runs split mid-sentence, rels and content types. */
function studentDocx(withOwnComment = false): ArrayBuffer {
  const own = withOwnComment
    ? `<w:commentRangeStart w:id="0"/><w:r><w:t>מבוא</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>`
    : `<w:r><w:t>מבוא</w:t></w:r>`;
  const files: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'word/document.xml':
      `<?xml version="1.0"?><w:document xmlns:w="${W}"><w:body>` +
      `<w:p>${own}</w:p>` +
      `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">הרגש הוא תגובה </w:t></w:r><w:r><w:t>אישית לאירועים שונים</w:t></w:r><w:r><w:t xml:space="preserve"> בסביבה.</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>נמצא כי הקשר חזק מאוד.</w:t></w:r></w:p>` +
      `</w:body></w:document>`,
  };
  if (withOwnComment) {
    files['word/comments.xml'] = `<?xml version="1.0"?><w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="התלמידה"><w:p><w:r><w:t>טיוטה</w:t></w:r></w:p></w:comment></w:comments>`;
  }
  return zip(files);
}

const buffer = (bytes: Uint8Array) => bytes.slice().buffer;

describe('her notes as real Word comments in the student\'s file', () => {
  const notes = [
    { id: 'a', quote: 'תגובה אישית לאירועים', body: 'הגדרה של מי? חסר מקור.' },
    { id: 'b', quote: 'הקשר חזק מאוד', body: 'מה גודל המתאם?\nלהוסיף r.' },
  ];

  it('puts each note on its exact words, in her name, and leaves the text as it was', async () => {
    const original = studentDocx();
    const out = await docxWithComments(original, notes, 'ליאורה חייבי', new Date('2026-12-23T10:00:00Z'));

    expect(out.placed).toBe(2);
    expect(out.unplaced).toEqual([]);

    const back = await readDocxComments(buffer(out.bytes));
    expect(back.comments.map((c) => [c.author, c.quote, c.body])).toEqual([
      ['ליאורה חייבי', 'תגובה אישית לאירועים', 'הגדרה של מי? חסר מקור.'],
      ['ליאורה חייבי', 'הקשר חזק מאוד', 'מה גודל המתאם?\nלהוסיף r.'],
    ]);
    // Not a word of the student's text is changed.
    expect(await readDocxText(buffer(out.bytes))).toBe(await readDocxText(original));
  });

  it('registers the comments part, so Word opens the file and shows them', async () => {
    const out = await docxWithComments(studentDocx(), notes, 'ליאורה חייבי');
    const text = new TextDecoder().decode(out.bytes);
    expect(text).toContain('/word/comments.xml');
    expect(text).toContain('relationships/comments');
    // The first entry of the archive is the content types, as Word writes it.
    expect(text.indexOf('[Content_Types].xml')).toBeLessThan(text.indexOf('word/document.xml'));
  });

  it('keeps the student\'s own comments and numbers hers after them', async () => {
    const out = await docxWithComments(studentDocx(true), notes.slice(0, 1), 'ליאורה חייבי');
    const back = await readDocxComments(buffer(out.bytes));
    expect(back.comments.map((c) => [c.id, c.author, c.quote])).toEqual([
      ['0', 'התלמידה', 'מבוא'],
      ['1', 'ליאורה חייבי', 'תגובה אישית לאירועים'],
    ]);
  });

  it('puts two notes on the same words, both of them', async () => {
    const second = { ...notes[1], id: 'c', body: 'ומה המובהקות?' };
    const out = await docxWithComments(studentDocx(), [notes[1], second], 'ליאורה חייבי');
    const back = await readDocxComments(buffer(out.bytes));
    expect(out.unplaced).toEqual([]);
    expect(back.comments.map((c) => c.quote)).toEqual(['הקשר חזק מאוד', 'הקשר חזק מאוד']);
  });

  it('returns a note whose words are no longer in the file, and places the rest', async () => {
    const gone = { id: 'c', quote: 'משפט שהתלמידה מחקה', body: 'לנסח מחדש' };
    const out = await docxWithComments(studentDocx(), [gone, notes[1]], 'ליאורה חייבי');
    expect(out.placed).toBe(1);
    expect(out.unplaced).toEqual([gone]);
  });

  it('writes her initials the way Word shows them', () => {
    expect(initialsOf('ליאורה חייבי')).toBe('לח');
  });
});
