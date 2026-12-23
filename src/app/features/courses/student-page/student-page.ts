import { isPdf, readPdfBlocks } from '../../../core/import/pdf-blocks';
import { extraTaskTitle } from '../../../core/tasks/task-import';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { AnnotationGenerator } from '../../../core/ai/annotation-generator';
import { GoogleDriveAuth } from '../../../core/drive/google-auth';
import { OwnFileSkip, OwnFolderReport, SyncService } from '../../../core/drive/sync';
import { DataStore } from '../../../core/data/data-store';
import { dayOf } from '../../../core/dates/hebrew-date';
import { readDocxBlocks } from '../../../core/import/docx-blocks';
import { DocxError } from '../../../core/import/docx-comments';
import { Submission, UUID } from '../../../core/models';
import { statusLine, submittedAt } from '../../../core/presentation/submission-status';
import {
  LIGHT_LABEL,
  lateNote,
  latePapers,
  progressOf,
} from '../../../core/progress/traffic-light';
import { Working } from '../../../shared/ui/working/working';

const CHECKED = new Set(['notes_sent', 'finalized']);

interface PaperRow {
  id: UUID;
  task: string;
  file: string;
  when: string | null;
  status: string;
  comments: number;
  decided: number;
  words: number | null;
  late: string | null;
  /** Read into Margin, so the review screen has something to show. */
  readable: boolean;
  /** The file itself in Drive, for a paper Margin could not read. */
  driveLink: string | null;
  /** False for a file she uploaded by hand. */
  fromDrive: boolean;
}

/**
 * One student in one course: her folder, her papers, and what to do with them.
 *
 * Papers waiting for her come first, then the ones already marked, so she can go
 * back to either. Opens in a tab of its own.
 */
@Component({
  selector: 'app-student-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DecimalPipe, NgTemplateOutlet, RouterLink, Working],
  templateUrl: './student-page.html',
  styleUrl: './student-page.scss',
})
export class StudentPage {
  protected readonly data = inject(DataStore);
  private readonly router = inject(Router);
  private readonly generator = inject(AnnotationGenerator);
  private readonly sync = inject(SyncService);
  protected readonly auth = inject(GoogleDriveAuth);

  protected readonly syncing = signal(false);
  protected readonly syncMessage = signal<string | null>(null);
  /** What the last sync found in her folder, file by file. */
  protected readonly folderReport = signal<OwnFolderReport | null>(null);

  protected readonly resultLabel: Record<string, string> = {
    created: 'נוספה',
    updated: 'עודכנה',
    unchanged: 'ללא שינוי',
    have: 'כבר אצלך',
    skipped: 'דולגה',
  };

  protected skipReason(reason: OwnFileSkip | undefined, task: string | undefined): string {
    switch (reason) {
      case 'task_taken':
        return `כבר יש לה עבודה במשימה "${task ?? ''}" מקובץ אחר, ולא החלפתי אותה.`;
      case 'same_paper':
        return 'זו אותה עבודה שכבר נמצאת אצלך, בקובץ אחר באותו שם.';
      case 'other_student':
        return 'הקובץ הזה כבר שייך לתלמידה אחרת.';
      case 'shortcut_unreadable':
        return 'זה קיצור דרך למסמך שהחשבון המחובר לא רואה.';
      case 'more_in_folder':
        return 'מהתיקייה הזו נלקח קובץ אחר, החדש ביותר. אם זה הקובץ הנכון, אפשר להוסיף אותו ידנית.';
      case 'no_open_task':
        return 'לכל המשימות כבר יש לה עבודה, ושם התיקייה לא אומר לאיזה שלב הקובץ שייך.';
      case 'continues_in_copy':
        return 'התלמידה ממשיכה לעבוד בעותק עם ההערות שלך, ומשם נקראת העבודה.';
      case 'removed_by_teacher':
        return 'הסרת את הקובץ הזה, אז הוא לא נכנס שוב.';
      case 'not_a_document':
        return 'זה לא מסמך (תמונה, טבלה או הקלטה), אז הוא לא נכנס כעבודה.';
      case 'folder_no_stage':
        return 'שם התיקייה לא מתאים לאף שלב בקורס. כדאי קודם להכניס את השלבים מהתרשים (בלשונית "סיכום משימות ותהליך"), ואז לסנכרן שוב.';
      default:
        return '';
    }
  }

  constructor() {
    // Opened in a tab of its own, nothing else has asked Google yet, and the
    // sync button waits on the answer.
    // Also where Google sends her back after connecting: the status picks up
    // the new connection, and the redirect's marks leave the address.
    void this.auth
      .refreshStatus()
      .catch(() => undefined)
      .then(() => clearDriveRedirect());
  }

  /** Off to Google's consent screen, and back to this same page afterwards. */
  protected connectDrive() {
    void this.auth.connect();
  }

  /** Brings in what is in her folder now. The whole course syncs with it. */
  protected async syncFolder() {
    this.syncing.set(true);
    this.syncMessage.set(null);
    this.folderReport.set(null);
    try {
      const outcome = await this.sync.syncNow();
      if (outcome.error) {
        this.syncMessage.set(outcome.error);
        return;
      }
      const report = outcome.ownFolders.find((r) => r.studentId === this.studentId()) ?? null;
      this.folderReport.set(report);
      if (!report) {
        this.syncMessage.set('הסנכרון הסתיים, אבל התיקייה שלה לא נבדקה. כדאי לבדוק שהיא רשומה בקורס.');
      } else if (!report.readable) {
        this.syncMessage.set(
          'לא הצלחתי לפתוח את התיקייה שלה. כדאי לבדוק שהקישור נכון ושהיא משותפת עם החשבון שמחובר לדרייב.',
        );
      } else if (!report.files.length) {
        this.syncMessage.set(
          'לא מצאתי קבצים בתיקייה, גם לא בתיקיות שבתוכה. ייתכן שהיא ריקה, או שהחשבון שמחובר לדרייב לא רואה את מה שבתוכה.',
        );
      } else {
        const inner = report.innerFolders
          ? report.innerFolders === 1
            ? ', כולל תיקייה אחת שבתוכה'
            : `, כולל ${report.innerFolders} תיקיות שבתוכה`
          : '';
        this.syncMessage.set(
          report.files.length === 1
            ? `נמצא קובץ אחד בתיקייה שלה${inner}:`
            : `נמצאו ${report.files.length} קבצים בתיקייה שלה${inner}:`,
        );
      }
    } finally {
      this.syncing.set(false);
    }
  }


  readonly studentId = input<string>('');

  protected readonly student = computed(
    () => this.data.students().find((s) => s.id === this.studentId()) ?? null,
  );
  protected readonly course = this.data.course;

  /** Her papers in this course, newest first. */
  private readonly papers = computed<Submission[]>(() => {
    const course = this.course();
    if (!course) return [];
    const tasks = new Set(this.data.assignmentsOf(course.id).map((t) => t.id));
    return this.data
      .submissions()
      .filter((p) => p.student_id === this.studentId() && tasks.has(p.assignment_id))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  });

  protected readonly progress = computed(() => {
    const course = this.course();
    if (!course) return null;
    const tasks = this.data.assignmentsOf(course.id);
    const dated = tasks.map((t) => ({ id: t.id, due: dayOf(t.due_at) }));
    const late = latePapers(dated, this.papers());
    const result = progressOf(
      dated,
      new Set(this.papers().map((p) => p.assignment_id)),
      new Date().toISOString().slice(0, 10),
      new Set(late.map((l) => l.taskId)),
    );
    return { ...result, label: LIGHT_LABEL[result.light], total: tasks.length };
  });

  private readonly rows = computed<PaperRow[]>(() => {
    const course = this.course();
    if (!course) return [];
    const tasks = this.data.assignmentsOf(course.id);
    const late = latePapers(
      tasks.map((t) => ({ id: t.id, due: dayOf(t.due_at) })),
      this.papers(),
    );
    const annotations = this.data.annotations();

    return this.papers().map((paper) => {
      const task = tasks.find((t) => t.id === paper.assignment_id);
      // The round the paper stands at: the one the review screen opens on.
      const round = this.data.roundFor(paper.id)?.id;
      const mine = annotations.filter(
        (a) => a.submission_id === paper.id && (!round || a.round_id === round),
      );
      const pending = mine.filter((a) => a.status === 'pending').length;
      const lateOne = late.find((l) => l.taskId === paper.assignment_id);
      return {
        id: paper.id,
        task: task?.title ?? 'עבודה',
        file: paper.drive_file_name ?? paper.title ?? '',
        when: submittedAt(paper.drive_created_at ?? paper.created_at),
        status: statusLine(paper.status, pending),
        comments: mine.length,
        decided: mine.length - pending,
        words: paper.word_count,
        late: lateOne ? lateNote(task?.title ?? '', lateOne.checked) : null,
        readable: !!this.data.roundFor(paper.id)?.document_blocks?.length,
        driveLink: paper.drive_web_view_link ?? null,
        fromDrive: !!paper.drive_file_id,
      };
    });
  });

  protected readonly waiting = computed(() =>
    this.rows().filter((r) => !CHECKED.has(this.statusOf(r.id))),
  );
  protected readonly checked = computed(() =>
    this.rows().filter((r) => CHECKED.has(this.statusOf(r.id))),
  );

  /** Tasks she has not handed in, which is where a new file goes. */
  protected readonly openTasks = computed(() => {
    const handed = new Set(this.papers().map((p) => p.assignment_id));
    return this.data.tasks().filter((t) => !handed.has(t.id));
  });

  // -- a file that is not her paper -------------------------------------------

  /** The paper she asked to remove, until she confirms or changes her mind. */
  protected readonly removingPaper = signal<UUID | null>(null);

  protected removePaper(paperId: UUID) {
    this.data.removePaper(paperId);
    this.removingPaper.set(null);
    // The last sync's list still says this file came in.
    this.folderReport.set(null);
    this.syncMessage.set(null);
  }

  /** Files she removed before, to take back if one was hers after all. */
  protected readonly removedFiles = computed(() =>
    (this.student()?.ignored_files ?? []).filter((f) => !f.replaced),
  );

  protected takeBack(fileId: string) {
    this.data.takeFileBack(this.studentId(), fileId);
    this.syncMessage.set('הקובץ ייכנס שוב בסנכרון הבא.');
  }

  /** She says the paper belongs to another task. */
  protected move(paperId: UUID, select: HTMLSelectElement) {
    if (select.value) this.data.moveSubmission(paperId, select.value);
    select.value = '';
  }

  private statusOf(id: UUID): string {
    return this.papers().find((p) => p.id === id)?.status ?? '';
  }

  // -- her folder -----------------------------------------------------------

  protected readonly editingFolder = signal(false);
  protected readonly folderDraft = signal('');
  protected readonly folderError = signal<string | null>(null);

  protected folderLink(id: string): string {
    return `https://drive.google.com/drive/folders/${id}`;
  }

  protected startFolder() {
    this.folderDraft.set(this.student()?.drive_folder_id ?? '');
    this.folderError.set(null);
    this.editingFolder.set(true);
  }

  /** A refusal stays on screen with the field still open, so nothing looks saved. */
  protected saveFolder() {
    if (!this.data.setStudentFolder(this.studentId(), this.folderDraft())) {
      this.folderError.set('זה לא נראה כמו קישור לתיקייה בדרייב. אפשר להעתיק את הכתובת מהדפדפן.');
      return;
    }
    this.folderError.set(null);
    this.editingFolder.set(false);
    // A new folder is a reason to look in it straight away.
    if (this.auth.isConnected() && this.student()?.drive_folder_id) void this.syncFolder();
  }

  // -- a file by hand -------------------------------------------------------

  protected readonly uploading = signal(false);
  protected readonly reading = signal(false);
  protected readonly uploadTask = signal<UUID | null>(null);
  protected readonly uploadError = signal<string | null>(null);

  protected async chooseFile(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.reading.set(true);
    this.uploadError.set(null);
    try {
      const pdf = isPdf(file.name, file.type);
      const bytes = await file.arrayBuffer();
      const blocks = pdf ? await readPdfBlocks(bytes) : await readDocxBlocks(bytes);
      if (!blocks.length) {
        this.uploadError.set(
          pdf
            ? 'ה־PDF הזה סרוק כתמונה, ואין בו טקסט לקרוא. אפשר לבקש ממנה קובץ Word או PDF שנשמר מ־Word.'
            : 'הקובץ ריק, אז אין מה להוסיף.',
        );
        return;
      }
      // A task holds one paper per student. When she has handed in all of them,
      // the file still comes in: it gets a task of its own, named after the file.
      const open = this.openTasks();
      const picked = open.find((t) => t.id === this.uploadTask()) ?? open[0];
      const target =
        picked ??
        this.data.createAssignment(
          extraTaskTitle(
            file.name,
            this.data.tasks().map((t) => t.title),
          ),
        );
      const created = this.data.addUploadedSubmission({
        assignmentId: target?.id,
        studentId: this.studentId(),
        title: null,
        blocks,
        text: blocks.map((b) => b.text).join('\n'),
        fileName: file.name,
      });
      if (!created) {
        this.uploadError.set('לא הצלחתי להוסיף את הקובץ. אפשר לנסות שוב.');
        return;
      }
      this.uploading.set(false);
      this.uploadTask.set(null);
    } catch (error) {
      this.uploadError.set(error instanceof DocxError ? error.hebrew : 'לא הצלחתי לקרוא את הקובץ.');
    } finally {
      this.reading.set(false);
    }
  }

  // -- processing -----------------------------------------------------------

  protected readonly processingId = signal<UUID | null>(null);
  protected readonly processError = signal<string | null>(null);
  /** What the server actually said, in small print, so a failure can be traced. */
  protected readonly processDetail = signal<string | null>(null);

  /** Drafts the comments, then opens them, since a draft she cannot see is lost. */
  protected async process(id: UUID) {
    this.processError.set(null);
    this.processDetail.set(null);
    this.processingId.set(id);
    try {
      const result = await this.generator.generate(id);
      if (!result) {
        this.processError.set(this.generator.state().message ?? 'העיבוד לא הצליח.');
        this.processDetail.set(this.generator.state().detail ?? null);
        return;
      }
      await this.router.navigate(['/review', id]);
    } finally {
      this.processingId.set(null);
    }
  }

  // -- her details ----------------------------------------------------------

  protected question(): string {
    const course = this.course();
    return (course && this.data.researchQuestion(this.studentId(), course.id)) ?? '';
  }

  protected saveQuestion(text: string) {
    const course = this.course();
    if (course) this.data.setResearchQuestion(this.studentId(), course.id, text);
  }

  protected readonly removing = signal(false);

  protected async remove() {
    const course = this.course();
    if (!course) return;
    this.data.removeFromCourse(this.studentId(), course.id);
    await this.router.navigate(['/courses', course.id, 'students']);
  }
}

export { extraTaskTitle };

function clearDriveRedirect() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('drive')) return;
  url.searchParams.delete('drive');
  url.searchParams.delete('drive_error');
  window.history.replaceState({}, '', url.toString());
}
