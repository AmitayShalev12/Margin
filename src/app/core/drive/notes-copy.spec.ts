import { TestBed } from '@angular/core/testing';

import { DataStore } from '../data/data-store';
import { WordCopy } from '../export/word-copy';
import { writeZip } from '../export/zip-writer';
import { readDocxComments } from '../import/docx-comments';
import { DriveApi } from './drive-api';
import { GoogleDriveAuth } from './google-auth';
import { mayWriteCopy } from './notes-copy';

/**
 * Her notes on the paper itself, in the student's folder. She was copying
 * each note into the document by hand, since students do not open the comment
 * history. Drive is played by a small fake that keeps what is written to it.
 */

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const paperFile = () =>
  writeZip(
    [
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>' },
      {
        name: 'word/document.xml',
        data: `<?xml version="1.0"?><w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>נמצא\u00a0כי הקשר חזק מאוד.</w:t></w:r></w:p></w:body></w:document>`,
      },
    ],
    new Date(2026, 0, 1),
  ).slice().buffer;

interface Stored {
  id: string;
  name: string;
  parents: string[];
  appProperties: Record<string, string>;
  sha256Checksum: string;
  bytes: ArrayBuffer;
}

const hash = async (bytes: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The two parts of an upload: what the file is, and its bytes. */
function parts(buffer: ArrayBuffer): { metadata: Record<string, any>; bytes: ArrayBuffer } {
  const text = new TextDecoder('latin1').decode(buffer);
  const boundary = text.slice(0, text.indexOf('\r\n'));
  const firstEnd = text.indexOf(`\r\n${boundary}`);
  const json = buffer.slice(text.indexOf('\r\n\r\n') + 4, firstEnd);
  const start = text.indexOf('\r\n\r\n', firstEnd) + 4;
  const end = text.lastIndexOf(`\r\n${boundary}--`);
  return { metadata: JSON.parse(new TextDecoder().decode(json)), bytes: buffer.slice(start, end) };
}

describe('her notes, saved on a copy in the student\'s Drive folder', () => {
  const realFetch = globalThis.fetch;
  let paper: Record<string, unknown>;
  let notes: { id: string; status: string; body: string }[];
  let files: Stored[];
  let calls: { method: string; url: string }[];
  let refuse: boolean;
  let posted: string[];
  let word: WordCopy;

  beforeEach(() => {
    localStorage.clear();
    paper = { id: 'p1', student_id: 's1', drive_file_id: 'orig', drive_mime_type: DOCX, drive_file_name: 'פרק א.docx' };
    notes = [{ id: 'n1', status: 'accepted', body: 'מה גודל המתאם?' }];
    files = [];
    calls = [];
    posted = [];
    refuse = false;

    globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = decodeURIComponent(String(input));
      const method = init.method ?? 'GET';
      calls.push({ method, url });
      const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.includes('/export?')) return new Response(paperFile());
      if (url.includes('fields=parents')) return ok({ parents: ['theory-folder'] });
      if (method === 'GET') return ok({ files });
      if (refuse) return new Response('{"error":"insufficientFilePermissions"}', { status: 403 });

      const { metadata, bytes } = parts(init.body as ArrayBuffer);
      const at = url.match(/files\/([^?]+)\?/)?.[1];
      const saved = {
        ...(files.find((f) => f.id === at) ?? { id: `copy-${files.length + 1}` }),
        ...metadata,
        bytes,
        sha256Checksum: await hash(bytes),
      } as Stored;
      files = [...files.filter((f) => f.id !== saved.id), saved];
      return ok({ id: saved.id, name: saved.name, webViewLink: `https://drive.test/${saved.id}` });
    }) as typeof fetch;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: GoogleDriveAuth, useValue: { accessToken: async () => 'token', invalidate: () => undefined } },
        { provide: DriveApi, useValue: { downloadFile: async () => paperFile() } },
        {
          provide: DataStore,
          useValue: {
            submission: () => paper,
            roundFor: () => ({ id: 'r1', round_number: 1 }),
            students: () => [{ id: 's1', drive_folder_id: 'her-folder' }],
            annotations: () =>
              notes.map((n) => ({ ...n, round_id: 'r1', anchor: { quote: 'הקשר חזק', block_index: 0, start: 8 } })),
            markAnnotationPosted: (id: string) => posted.push(id),
          },
        },
      ],
    });
    word = TestBed.inject(WordCopy);
  });

  afterEach(() => (globalThis.fetch = realFetch));

  it('puts the copy beside the paper, with the notes on their words in her name', async () => {
    await word.saveToDrive('p1', 'ליאורה חייבי');

    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('פרק א - עם הערות.docx');
    expect(files[0].parents).toEqual(['theory-folder']);
    expect(files[0].appProperties['marginNotesFor']).toBe('p1');
    const { comments } = await readDocxComments(files[0].bytes);
    expect(comments.map((c) => [c.author, c.quote, c.body])).toEqual([['ליאורה חייבי', 'הקשר חזק', 'מה גודל המתאם?']]);
    expect(posted).toEqual(['n1']);
    expect(word.saved()?.link).toBe('https://drive.test/copy-1');
    // Nothing was written to the student's own file.
    expect(calls.filter((c) => c.method !== 'GET').every((c) => !c.url.includes('orig'))).toBe(true);
  });

  it('does the same for a Google Doc, through its Word export', async () => {
    paper = { ...paper, drive_mime_type: 'application/vnd.google-apps.document', drive_file_name: 'רקע' };
    await word.saveToDrive('p1', 'ליאורה');

    expect(calls.some((c) => c.url.includes('/orig/export?'))).toBe(true);
    expect(files[0].name).toBe('רקע - עם הערות.docx');
  });

  it('replaces its own copy when saved again, and never one somebody worked in', async () => {
    await word.saveToDrive('p1', 'ליאורה');
    notes = [...notes, { id: 'n2', status: 'edited', body: 'מקור?' }];
    await word.saveToDrive('p1', 'ליאורה');
    expect(files).toHaveLength(1);
    expect((await readDocxComments(files[0].bytes)).comments).toHaveLength(2);

    files[0] = { ...files[0], sha256Checksum: 'changed-by-the-student' };
    const hers = files[0].bytes;
    await word.saveToDrive('p1', 'ליאורה');
    expect(files).toHaveLength(2);
    expect(files.find((f) => f.sha256Checksum === 'changed-by-the-student')?.bytes).toBe(hers);
  });

  it('says what to ask for when the folder does not let her save', async () => {
    refuse = true;
    await word.saveToDrive('p1', 'ליאורה');

    expect(word.message()).toContain('הרשאת עריכה');
    expect(posted).toEqual([]);
    expect(word.saved()).toBeNull();
  });

  it('cannot write to a file without its own mark', () => {
    expect(mayWriteCopy({ id: 'orig' }, { marginNotesFor: 'p1' })).toBe(false);
    expect(mayWriteCopy({ id: 'x', appProperties: { marginNotesFor: 'other' } }, { marginNotesFor: 'p1' })).toBe(false);
    expect(mayWriteCopy(null, {})).toBe(false);
    expect(mayWriteCopy(null, { marginNotesFor: 'p1' })).toBe(true);
  });
});
