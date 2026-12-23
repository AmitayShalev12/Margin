import { Injectable, inject, signal } from '@angular/core';

import { DataStore } from '../data/data-store';
import { DOCX_MIME, DriveApi, DriveError } from '../drive/drive-api';
import { UUID } from '../models';
import { NoteToPlace, docxWithComments } from './docx-with-comments';

/** Where the name she signs her comments with is kept, in this browser. */
const AUTHOR_KEY = 'margin.commentAuthor';

/**
 * The student's Word file with her notes in it, to download.
 *
 * Most of her students hand in Word files, and the "add the notes to the
 * document" button only knew Google Docs. This downloads the student's own
 * file from Drive, puts every note she accepted or rewrote into a copy as a
 * real Word comment on its sentence, in her name, and saves the copy on her
 * computer for her to send. The file in Drive is not touched.
 */
@Injectable({ providedIn: 'root' })
export class WordCopy {
  private readonly data = inject(DataStore);
  private readonly api = inject(DriveApi);

  private readonly _busy = signal(false);
  private readonly _message = signal<string | null>(null);
  readonly busy = this._busy.asReadonly();
  readonly message = this._message.asReadonly();

  /** Whether this paper is a Word file in Drive. */
  isWord(submissionId: UUID): boolean {
    const paper = this.data.submission(submissionId);
    return !!paper?.drive_file_id && (paper.drive_mime_type === DOCX_MIME || /\.docx$/i.test(paper.drive_file_name ?? ''));
  }

  /** The notes she decided on in the current round, in reading order. */
  notes(submissionId: UUID): NoteToPlace[] {
    const roundId = this.data.roundFor(submissionId)?.id;
    if (!roundId) return [];
    return this.data
      .annotations()
      .filter((a) => a.round_id === roundId && (a.status === 'accepted' || a.status === 'edited'))
      .sort((a, b) => a.anchor.block_index - b.anchor.block_index || a.anchor.start - b.anchor.start)
      .map((a) => ({ id: a.id, quote: a.anchor.quote, body: a.body }));
  }

  author(): string {
    try {
      return localStorage.getItem(AUTHOR_KEY) ?? '';
    } catch {
      return '';
    }
  }

  setAuthor(name: string) {
    try {
      localStorage.setItem(AUTHOR_KEY, name.trim());
    } catch {
      // Remembering the name is a convenience; she can type it again.
    }
  }

  /** Builds the copy and saves it on her computer. */
  async download(submissionId: UUID, author: string): Promise<void> {
    const paper = this.data.submission(submissionId);
    const notes = this.notes(submissionId);
    if (!paper?.drive_file_id || !notes.length || !author.trim()) return;

    this._busy.set(true);
    this._message.set(null);
    try {
      const original = await this.api.downloadFile(paper.drive_file_id);
      const result = await docxWithComments(original, notes, author.trim());
      this.setAuthor(author);

      const name = (paper.drive_file_name ?? 'עבודה.docx').replace(/\.docx$/i, '');
      const url = URL.createObjectURL(
        new Blob([result.bytes.slice().buffer], { type: DOCX_MIME }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `${name} - עם הערות.docx`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      const placed = result.placed === 1 ? 'הערה אחת נכנסה' : `${result.placed} הערות נכנסו`;
      this._message.set(
        result.unplaced.length
          ? `${placed} לקובץ. ${result.unplaced.length} לא נכנסו, כי המשפט שלהן כבר לא מופיע בקובץ כמו שהוא: ${result.unplaced.map((n) => `"${n.quote}"`).join(', ')}.`
          : `${placed} לקובץ. הוא נשמר בתיקיית ההורדות שלך.`,
      );
    } catch (error) {
      this._message.set(
        error instanceof DriveError ? error.hebrew : 'לא הצלחתי להכין את הקובץ. אפשר לנסות שוב.',
      );
    } finally {
      this._busy.set(false);
    }
  }
}
