import { Injectable, inject, signal } from '@angular/core';

import { DataStore } from '../data/data-store';
import { DOCX_MIME, DriveApi, DriveError } from '../drive/drive-api';
import { GOOGLE_DOC_MIME } from '../drive/drive-types';
import { NotesCopyDrive } from '../drive/notes-copy';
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
  private readonly copies = inject(NotesCopyDrive);
  /** The copy just saved in Drive, to open. */
  private readonly _saved = signal<{ paperId: UUID; link: string } | null>(null);
  readonly saved = this._saved.asReadonly();

  /** Whether this paper is a Word file in Drive. */
  isWord(submissionId: UUID): boolean {
    const paper = this.data.submission(submissionId);
    return !!paper?.drive_file_id && (paper.drive_mime_type === DOCX_MIME || /\.docx$/i.test(paper.drive_file_name ?? ''));
  }

  /** Whether the notes can go into a copy of this paper: a Word file or a Google Doc in Drive. */
  canCopy(submissionId: UUID): boolean {
    const paper = this.data.submission(submissionId);
    return (
      this.isWord(submissionId) ||
      (!!paper?.drive_file_id && paper.drive_mime_type === GOOGLE_DOC_MIME)
    );
  }

  /** The name to sign with: the one she used last, else the one on her Google account. */
  async suggestAuthor(): Promise<string> {
    return this.author() || (await this.copies.accountName().catch(() => ''));
  }

  /**
   * Saves the paper with her notes in it in the student's own folder in Drive.
   *
   * She was copying each note into the document by hand, because students do
   * not look in the comment history, which is where Google puts comments an
   * app adds. The notes are Word comments on their sentences in a copy beside
   * the paper; the paper itself is not touched. Saving again in the same
   * round replaces the copy, unless the student has started working in it.
   */
  async saveToDrive(submissionId: UUID, author: string): Promise<void> {
    const paper = this.data.submission(submissionId);
    const round = this.data.roundFor(submissionId);
    const notes = this.notes(submissionId);
    if (this._busy() || !paper?.drive_file_id || !round || !notes.length || !author.trim()) return;

    this._busy.set(true);
    this._message.set(null);
    this._saved.set(null);
    try {
      const original = await this.original(submissionId);
      const result = await docxWithComments(original, notes, author.trim());
      if (!result.placed) {
        this._message.set('אף אחד מהמשפטים שהערת עליהם לא מופיע בקובץ כמו שהוא עכשיו, אז לא שמרתי עותק.');
        return;
      }
      this.setAuthor(author);

      const student = this.data.students().find((s) => s.id === paper.student_id);
      const folder =
        (await this.copies.folderOf(paper.drive_file_id).catch(() => null)) ?? student?.drive_folder_id;
      if (!folder) {
        this._message.set('לא מצאתי את התיקייה של התלמידה בדרייב. אפשר להוריד את הקובץ ולשלוח לה אותו.');
        return;
      }

      const old = await this.copies.untouchedCopy(paper.id, round.round_number);
      const file = await this.copies.save({
        paperId: paper.id,
        round: round.round_number,
        name: this.copyName(paper.drive_file_name),
        folder,
        bytes: result.bytes,
        // A copy that became the paper itself is the student's now.
        target: old && old.id !== paper.drive_file_id ? old : null,
      });

      const missing = new Set(result.unplaced.map((n) => n.id));
      for (const note of notes) {
        if (!missing.has(note.id)) this.data.markAnnotationPosted(note.id, `copy:${file.id}`);
      }
      this._saved.set({
        paperId: paper.id,
        link: file.webViewLink ?? `https://drive.google.com/file/d/${file.id}/view`,
      });
      this._message.set(this.told(result, 'העותק נשמר בתיקייה של התלמידה בדרייב.'));
    } catch (error) {
      this._message.set(
        error instanceof DriveError && (error.kind === 'forbidden' || error.kind === 'not_found')
          ? 'אין לך הרשאת עריכה בתיקייה של התלמידה, אז אי אפשר לשמור שם. צריך לבקש ממנה לשתף אותך כ"עורכת". בינתיים אפשר להוריד את הקובץ.'
          : error instanceof DriveError
            ? error.hebrew
            : 'לא הצלחתי לשמור את העותק. אפשר לנסות שוב.',
      );
    } finally {
      this._busy.set(false);
    }
  }

  private original(submissionId: UUID): Promise<ArrayBuffer> {
    const id = this.data.submission(submissionId)!.drive_file_id!;
    return this.isWord(submissionId) ? this.api.downloadFile(id) : this.copies.exportDocx(id);
  }

  private copyName(fileName: string | null): string {
    const base = (fileName ?? 'עבודה').replace(/\.docx$/i, '').replace(/( - עם הערות)+$/, '');
    return `${base} - עם הערות.docx`;
  }

  private told(result: { placed: number; unplaced: NoteToPlace[] }, where: string): string {
    const placed = result.placed === 1 ? 'הערה אחת נכנסה לקובץ.' : `${result.placed} הערות נכנסו לקובץ.`;
    const missing = result.unplaced.length
      ? ` ${result.unplaced.length === 1 ? 'הערה אחת לא נכנסה' : `${result.unplaced.length} הערות לא נכנסו`}, כי המשפט שלהן לא מופיע בקובץ כמו שהוא: ${result.unplaced.map((n) => `"${n.quote}"`).join(', ')}.`
      : '';
    return `${placed}${missing} ${where}`;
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
      const original = await this.original(submissionId);
      const result = await docxWithComments(original, notes, author.trim());
      this.setAuthor(author);

      const url = URL.createObjectURL(
        new Blob([result.bytes.slice().buffer], { type: DOCX_MIME }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = this.copyName(paper.drive_file_name);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      this._message.set(this.told(result, 'הוא נשמר בתיקיית ההורדות שלך.'));
    } catch (error) {
      this._message.set(
        error instanceof DriveError ? error.hebrew : 'לא הצלחתי להכין את הקובץ. אפשר לנסות שוב.',
      );
    } finally {
      this._busy.set(false);
    }
  }
}
