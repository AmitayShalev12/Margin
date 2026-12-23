import { readZipAll } from '../import/zip';
import { writeZip } from './zip-writer';

/**
 * The student's own Word file, with her notes in it as real Word comments.
 *
 * She wanted the notes to reach the student the way a person's comments do:
 * in the document, on the very words, in her name. Google Docs could only
 * approximate that; in a Word file it is exact. Each note is a Word comment
 * anchored to the sentence it is about, so the student opens the file and
 * sees Liora's comments beside her text, as if Liora had typed them in Word.
 *
 * A copy: the student's file is never changed. A note whose words are no
 * longer in the file (the student rewrote the sentence) is not placed, and is
 * returned so the screen can name it.
 */

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const COMMENTS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const COMMENTS_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml';

const DOCUMENT = 'word/document.xml';
const COMMENTS = 'word/comments.xml';
const RELS = 'word/_rels/document.xml.rels';
const TYPES = '[Content_Types].xml';

export interface NoteToPlace {
  id: string;
  /** The words of the paper it is about, exactly. */
  quote: string;
  /** What she wrote. */
  body: string;
}

export interface CommentedDocx {
  bytes: Uint8Array;
  placed: number;
  /** Notes whose words are not in the file any more. */
  unplaced: NoteToPlace[];
}

/** Text of one run: its w:t pieces, in order. Tabs and breaks count for nothing. */
function runText(run: Element): string {
  return [...run.getElementsByTagNameNS(W, 't')].map((t) => t.textContent ?? '').join('');
}

/** The runs of a paragraph that hold text, in reading order (inside links too). */
function textRuns(p: Element): Element[] {
  return [...p.getElementsByTagNameNS(W, 'r')].filter((r) => r.getElementsByTagNameNS(W, 't').length > 0);
}

/** The paragraph's own text, with no inner paragraphs (a text box) counted twice. */
function paragraphText(p: Element): string {
  return textRuns(p)
    .filter((r) => nearestParagraph(r) === p)
    .map(runText)
    .join('')
    // One character for one, so offsets still hold.
    .replace(/\u00a0/g, ' ');
}

function nearestParagraph(node: Element): Element | null {
  let at: Element | null = node.parentElement;
  while (at && !(at.namespaceURI === W && at.localName === 'p')) at = at.parentElement;
  return at;
}

/** Splits a run's text after `offset` characters; returns the new second half. */
function splitRun(run: Element, offset: number): Element {
  const t = run.getElementsByTagNameNS(W, 't')[0];
  const text = t.textContent ?? '';
  const tail = run.cloneNode(true) as Element;
  // A run with several text pieces keeps only the first in each half, so the
  // split stays exact: the rest move whole to the second half.
  for (const extra of [...run.getElementsByTagNameNS(W, 't')].slice(1)) extra.parentNode!.removeChild(extra);
  t.textContent = text.slice(0, offset);
  t.setAttribute('xml:space', 'preserve');
  const tailPieces = [...tail.getElementsByTagNameNS(W, 't')];
  tailPieces[0].textContent = text.slice(offset);
  tailPieces[0].setAttribute('xml:space', 'preserve');
  run.parentNode!.insertBefore(tail, run.nextSibling);
  return tail;
}

/**
 * The run that begins exactly `offset` characters into the paragraph,
 * splitting one if the offset falls inside it. Null when the offset is the
 * paragraph's end.
 */
function boundaryAt(p: Element, offset: number): Element | null {
  let pos = 0;
  for (const run of textRuns(p).filter((r) => nearestParagraph(r) === p)) {
    const pieces = [...run.getElementsByTagNameNS(W, 't')];
    const first = (pieces[0]?.textContent ?? '').length;
    const len = runText(run).length;
    if (offset === pos) return run;
    if (offset < pos + len) {
      // Inside the first piece: split there. Further in: split off the first piece and look again.
      return offset - pos <= first ? splitRun(run, offset - pos) : boundaryAt(p, pos + first) && boundaryAt(p, offset);
    }
    pos += len;
  }
  return null;
}

/** Puts one comment's range around the quote in this paragraph. False when it is not there. */
function anchor(doc: Document, p: Element, quote: string, id: number): boolean {
  const at = paragraphText(p).indexOf(quote);
  if (at < 0 || !quote) return false;
  const end = at + quote.length;

  const first = boundaryAt(p, at);
  if (!first) return false;
  const after = boundaryAt(p, end);
  const own = textRuns(p).filter((r) => nearestParagraph(r) === p);
  const last = after ? own[own.indexOf(after) - 1] : own[own.length - 1];
  if (!last) return false;

  const start = doc.createElementNS(W, 'w:commentRangeStart');
  start.setAttributeNS(W, 'w:id', String(id));
  first.parentNode!.insertBefore(start, first);

  const stop = doc.createElementNS(W, 'w:commentRangeEnd');
  stop.setAttributeNS(W, 'w:id', String(id));
  const reference = doc.createElementNS(W, 'w:r');
  const mark = doc.createElementNS(W, 'w:commentReference');
  mark.setAttributeNS(W, 'w:id', String(id));
  reference.appendChild(mark);
  last.parentNode!.insertBefore(stop, last.nextSibling);
  stop.parentNode!.insertBefore(reference, stop.nextSibling);
  return true;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function commentXml(id: number, author: string, initials: string, date: string, body: string): string {
  const paragraphs = body
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`)
    .join('');
  return `<w:comment w:id="${id}" w:author="${escapeXml(author)}" w:date="${date}" w:initials="${escapeXml(initials)}">${paragraphs || '<w:p/>'}</w:comment>`;
}

/** Her initials, the way Word shows them on a comment: the first letter of each name. */
export function initialsOf(author: string): string {
  return author
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 3);
}

/**
 * Writes the notes into a copy of the Word file.
 *
 * Each note goes on the first place its words appear that no earlier note
 * took, so two notes on the same words in different paragraphs land each in
 * its own.
 */
export async function docxWithComments(
  original: ArrayBuffer,
  notes: readonly NoteToPlace[],
  author: string,
  at: Date = new Date(),
): Promise<CommentedDocx> {
  const parts = await readZipAll(original);
  const decode = (name: string) => {
    const part = parts.find((p) => p.name === name);
    return part ? new TextDecoder().decode(part.data) : null;
  };
  const documentXml = decode(DOCUMENT);
  if (!documentXml) throw new Error('No word/document.xml');

  const parser = new DOMParser();
  const doc = parser.parseFromString(documentXml, 'application/xml');
  const existingComments = decode(COMMENTS);
  const commentsDoc = existingComments ? parser.parseFromString(existingComments, 'application/xml') : null;

  // Ids already in use, so new comments never collide with the student's own.
  let nextId =
    Math.max(
      -1,
      ...[...(commentsDoc?.getElementsByTagNameNS(W, 'comment') ?? [])].map((c) =>
        Number(c.getAttributeNS(W, 'id') ?? c.getAttribute('w:id') ?? -1),
      ),
    ) + 1;

  const paragraphs = [...doc.getElementsByTagNameNS(W, 'p')];
  const taken = new Map<Element, string[]>();
  const placed: string[] = [];
  const unplaced: NoteToPlace[] = [];
  const date = at.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const initials = initialsOf(author);

  for (const note of notes) {
    const quote = note.quote.trim().replace(/\u00a0/g, ' ');
    const homes = paragraphs.filter((p) => paragraphText(p).includes(quote));
    // All taken means two notes on the same words: both go there, as in Word.
    const home = homes.find((p) => !(taken.get(p) ?? []).includes(quote)) ?? homes[0];
    if (!home || !anchor(doc, home, quote, nextId)) {
      unplaced.push(note);
      continue;
    }
    taken.set(home, [...(taken.get(home) ?? []), quote]);
    placed.push(commentXml(nextId, author, initials, date, note.body));
    nextId += 1;
  }

  const out = new Map(parts.map((p) => [p.name, p.data as string | Uint8Array]));
  out.set(DOCUMENT, new XMLSerializer().serializeToString(doc));

  if (placed.length) {
    if (existingComments) {
      out.set(COMMENTS, existingComments.replace(/<\/w:comments>\s*$/, `${placed.join('')}</w:comments>`));
    } else {
      out.set(
        COMMENTS,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${W}">${placed.join('')}</w:comments>`,
      );
    }

    const rels = decode(RELS);
    if (rels && !rels.includes(COMMENTS_REL)) {
      const relsDoc = parser.parseFromString(rels, 'application/xml');
      const ids = [...relsDoc.getElementsByTagNameNS(REL_NS, 'Relationship')].map((r) => r.getAttribute('Id') ?? '');
      let n = ids.length + 1;
      while (ids.includes(`rId${n}`)) n += 1;
      out.set(
        RELS,
        rels.replace(
          /<\/Relationships>\s*$/,
          `<Relationship Id="rId${n}" Type="${COMMENTS_REL}" Target="comments.xml"/></Relationships>`,
        ),
      );
    } else if (!rels) {
      out.set(
        RELS,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${COMMENTS_REL}" Target="comments.xml"/></Relationships>`,
      );
    }

    const types = decode(TYPES);
    if (types && !types.includes('/word/comments.xml')) {
      out.set(
        TYPES,
        types.replace(/<\/Types>\s*$/, `<Override PartName="/word/comments.xml" ContentType="${COMMENTS_TYPE}"/></Types>`),
      );
    } else if (!types) {
      out.set(TYPES, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="${CT_NS}"><Override PartName="/word/comments.xml" ContentType="${COMMENTS_TYPE}"/></Types>`);
    }
  }

  // The content-types part first, as Word writes it.
  const names = [...out.keys()].sort((a, b) => (a === TYPES ? -1 : b === TYPES ? 1 : 0));
  return {
    bytes: writeZip(names.map((name) => ({ name, data: out.get(name)! })), at),
    placed: placed.length,
    unplaced,
  };
}
