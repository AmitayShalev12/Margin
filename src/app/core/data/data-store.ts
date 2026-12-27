import { AssistantConversation } from '../assistant/conversation';
import { MAX_TASKS } from '../tasks/task-import';
import { MessageTemplate } from '../messages/student-message';
import { currentYearLabel, yearChoices, yearKey } from '../dates/hebrew-date';
import { ContactField, RosterPlan } from '../roster/roster';
import { Injectable, computed, inject, signal } from '@angular/core';

import { buildCategories } from '../grading/categories';
import { proposedRubricFor } from '../grading/stage-rubrics';
import { criterionKey } from '../grading/scoring';
import { StandingScore, sectionsForStage, standingScores } from '../grading/stage-sections';
import { SEMINAR_STAGES, isSeminarStage, mapGap, sameStage } from '../tasks/seminar-map';
import { buildEntries } from '../grading/entries';
import { normaliseName } from '../drive/file-name';
import { newId, derivedId } from '../ids';
import { describeEdit } from '../learning/style-profile';
import { herWriting } from '../learning/voice';
import {
  DocumentBlock,
  CommentTone,
  DiscussionTurn,
  Annotation,
  AnnotationKind,
  TextAnchor,
  AnnotationStatus,
  Assignment,
  Course,
  CourseMaterial,
  CourseMaterialKind,
  CourseRuleOrigin,
  RuleGroup,
  RuleGroupInfo,
  DEFAULT_RULE_GROUPS,
  CourseRuleKind,
  CourseRule,
  CourseStudent,
  GradingCriterionScore,
  ScoringMode,
  GradingFormCategory,
  IgnoredFile,
  GradingFormEntry,
  LearningAction,
  LearningFeedbackLog,
  LearningTargetType,
  ReliabilityCheck,
  Submission,
  SubmissionRound,
  SubmissionStatus,
  Student,
  StudentEmail,
  StudentGradingForm,
  TeacherStyleExample,
  UUID,
} from '../models';
import { UnmatchedFile } from '../drive/sync';
import { SupabaseService } from '../supabase/supabase';
import { NOT_SIGNED_IN, PersistedSnapshot, Repository } from './repository';

/**
 * The app's record store.
 *
 * It starts out holding the seeded demonstration records, layers anything
 * durable over them on boot, and writes every change straight back out. Field
 * names and shapes are the Supabase tables' exactly, so the repository can
 * upsert records as they are.
 *
 * Writes are fire-and-forget: the signal updates immediately so the screen
 * never waits on the network, and a failure surfaces on `persistError`
 * instead of being swallowed.
 */

/**
 * A read or write that did not reach Postgres.
 *
 * An object rather than a message string, and for a reason that bit: a signal
 * holding the same string twice never emits, so dismissing a failure and then
 * hitting the identical one again would tell her nothing. The count changes
 * every time, so every failure surfaces.
 */
export interface PersistFailure {
  /** `load` means her records never arrived; `save` means work is unsaved. */
  kind: 'load' | 'save';
  /** Failures since she was last told. */
  count: number;
  /** True when the cause is simply that nobody is signed in. */
  signedOut: boolean;
  /**
   * Every distinct raw error since she was last told, not just the newest.
   *
   * One decision queues three writes — the comment, the learning log, the
   * grading-form line — and they fail together when their shared parent is
   * missing. Keeping only the last one to settle named whichever table came
   * last in the queue, which sent a real investigation after the wrong table
   * while the actual failure was one level up.
   */
  details: string[];
}

export type SyncPhase = 'idle' | 'syncing' | 'error';

export interface SyncState {
  phase: SyncPhase;
  last_synced_at: string | null;
  /** Hebrew, teacher-facing. Null when the last sync was clean. */
  message: string | null;
  created: number;
  updated: number;
  /**
   * How many of them a student shared directly, rather than dropping into the
   * year folder. Kept apart because "the folder is empty" and "nobody shared
   * anything" are different problems with different fixes.
   */
  shared: number;
  /** Files that produced no submission, and why — never just how many. */
  unmatched: UnmatchedFile[];
}

const IDLE: SyncState = {
  phase: 'idle',
  last_synced_at: null,
  message: null,
  created: 0,
  updated: 0,
  shared: 0,
  unmatched: [],
};

/**
 * The folder id inside whatever she pasted.
 *
 * Drive folder URLs look like `https://drive.google.com/drive/folders/<id>?usp=sharing`,
 * and the id is the only part that matters. Taking the whole URL would store a
 * string no API call can use, and it would look saved.
 */
export function folderIdFrom(value: string): string | null {
  const text = value.trim();
  if (!text) return null;

  const fromUrl = /\/folders\/([A-Za-z0-9_-]+)/.exec(text);
  if (fromUrl) return fromUrl[1];

  // Already an id: no slashes, no spaces.
  return /^[A-Za-z0-9_-]{10,}$/.test(text) ? text : null;
}

const YEAR_KEY = 'margin.year';
/** Before this, style was shared across courses. See docs/restructure-decisions.md. */
const STYLE_SPLIT_AT = '2026-11-06';

function readSavedYear(): string | null {
  try {
    return localStorage.getItem(YEAR_KEY);
  } catch {
    return null;
  }
}

/** A student's form as it stands: see `DataStore.formStanding`. */
export interface FormStanding {
  rows: {
    id: UUID;
    key: string;
    name: string;
    section: string | null;
    manual: boolean;
    maxPoints: number;
    now: StandingScore | null;
  }[];
  /** Sections no stage has scored yet. */
  open: number;
  points: number;
  outOf: number;
  /** The form's total as a percentage, once every section has a score. */
  percent: number | null;
  /** False for a course with one task, where the paper is the whole form. */
  several: boolean;
}

@Injectable({ providedIn: 'root' })
export class DataStore {
  private readonly repository = inject(Repository);
  private readonly supabase = inject(SupabaseService);

  private readonly folders = signal<Record<UUID, string>>({});
  /**
   * Empty until she makes something.
   *
   * There is no demonstration course any more, and nothing on any screen that
   * she did not create or that did not come out of her Drive. The app used to
   * start holding a fictional teacher's course, roster and marked-up papers,
   * which read as real — the names rendered, the AI prompt quoted them, and
   * the first write against one was refused by RLS for a reason that looked
   * like a permissions bug rather than "this record was never yours".
   */
  /**
   * Every course she has, and which of them is on screen.
   *
   * `_courses` holds one row per course-year — "סמינריון תשפ״ו" and
   * "סמינריון תשפ״ז" are separate rows sharing a name, which is what the data
   * already looked like. The screen groups them by name and offers the years
   * underneath; nothing had to move for that, and each year keeps its own
   * roster, assignments and papers, which is the truth about how she teaches.
   */
  private readonly _courses = signal<Course[]>([]);
  private readonly _selectedCourseId = signal<UUID | null>(null);
  private readonly _assignments = signal<Assignment[]>([]);
  /** The year at the top of the screen. Null until she or a course has set one. */
  private readonly _selectedYear = signal<string | null>(readSavedYear());
  private readonly _submissions = signal<Submission[]>([]);
  private readonly _rounds = signal<SubmissionRound[]>([]);
  private readonly _students = signal<Student[]>([]);
  private readonly _courseStudents = signal<CourseStudent[]>([]);
  private readonly _courseRules = signal<CourseRule[]>([]);
  private readonly _courseMaterials = signal<CourseMaterial[]>([]);
  private readonly _gradingCategories = signal<GradingFormCategory[]>([]);
  /** Headings of every course: the signal above holds the current course's only. */
  private categoryHistory: GradingFormCategory[] = [];
  /** Criteria that belong to one task, across her courses: each task's own rubric. */
  private readonly _stageCriteria = signal<GradingFormCategory[]>([]);
  private readonly _gradingEntries = signal<GradingFormEntry[]>([]);
  private readonly _criterionScores = signal<GradingCriterionScore[]>([]);
  private readonly _studentForms = signal<StudentGradingForm[]>([]);
  private readonly _studentEmails = signal<StudentEmail[]>([]);
  private readonly _reliabilityChecks = signal<ReliabilityCheck[]>([]);
  private readonly _annotations = signal<Annotation[]>([]);
  private readonly _feedbackLogs = signal<LearningFeedbackLog[]>([]);
  private readonly _styleExamples = signal<TeacherStyleExample[]>([]);
  private readonly _sync = signal<SyncState>(IDLE);
  private readonly _hydrated = signal(false);
  private readonly _loadedHers = signal(false);
  private readonly _persistError = signal<PersistFailure | null>(null);

  /** True once durable records have been layered in. */
  readonly hydrated = this._hydrated.asReadonly();

  /**
   * True when the records on screen came from her account.
   *
   * Distinct from `hydrated`, which only means startup finished. After a failed
   * load the screens show the seeded demonstration course, and anything that
   * writes one of those rows is refused — a seeded student carries the
   * demonstration teacher's id, so `students_owner` rejects it every time. The
   * app must not offer actions over records it knows are not hers.
   */
  readonly loadedHerRecords = this._loadedHers.asReadonly();
  readonly persistError = this._persistError.asReadonly();

  readonly students = this._students.asReadonly();
  readonly courseStudents = this._courseStudents.asReadonly();
  /**
   * The rules in force here: this course's, plus the ones she made global.
   *
   * `course_id === null` means every course she teaches. Filtered at the point
   * of reading rather than copied at the point of writing, so correcting a
   * global rule corrects it everywhere at once — which is the difference she
   * chose between sharing and copying.
   */
  readonly courseRules = computed(() => {
    const here = this._course()?.id ?? null;
    return this._courseRules().filter((r) => r.course_id === null || r.course_id === here);
  });

  readonly courseMaterials = computed(() => {
    const here = this._course()?.id ?? null;
    return this._courseMaterials().filter((m) => m.course_id === null || m.course_id === here);
  });

  /** Everything on record, across every course. For the knowledge-base screen. */
  readonly allCourseRules = this._courseRules.asReadonly();
  readonly allCourseMaterials = this._courseMaterials.asReadonly();
  readonly gradingCategories = this._gradingCategories.asReadonly();
  readonly gradingEntries = this._gradingEntries.asReadonly();
  readonly allCriterionScores = this._criterionScores.asReadonly();
  readonly studentForms = this._studentForms.asReadonly();
  readonly studentEmails = this._studentEmails.asReadonly();
  readonly reliabilityChecks = this._reliabilityChecks.asReadonly();
  readonly submissions = this._submissions.asReadonly();
  readonly rounds = this._rounds.asReadonly();
  readonly annotations = this._annotations.asReadonly();
  readonly sync = this._sync.asReadonly();

  /** Every decision she has made on a drafted comment, newest last. */
  readonly feedbackLogs = this._feedbackLogs.asReadonly();
  readonly styleExamples = this._styleExamples.asReadonly();

  /**
   * Her own words in this course, newest first: what the model learns from.
   *
   * Style belongs to one course. Examples imported before that was so have no
   * course that means anything, so they stay in every course until she decides
   * where they belong. Nothing already learned is removed.
   */
  readonly herWriting = computed(() => {
    const here = this._course()?.id ?? null;
    const papers = new Set(this.courseSubmissions().map((p) => p.id));
    return herWriting({
      examples: this._styleExamples().filter(
        (e) => e.course_id === null || e.course_id === here || e.created_at < STYLE_SPLIT_AT,
      ),
      annotations: this._annotations().filter((a) => papers.has(a.submission_id)),
      scores: this._criterionScores().filter((s) => papers.has(s.submission_id)),
      emails: this._studentEmails().filter((e) => papers.has(e.submission_id)),
    });
  });

  /** Her decisions in this course: strict and lenient courses stay apart. */
  readonly courseFeedbackLogs = computed(() => {
    const here = this._course()?.id;
    return this._feedbackLogs().filter((l) => l.course_id === here);
  });

  private readonly _conversations = signal<AssistantConversation[]>([]);
  /** Her saved chats with the assistant, newest first. */
  readonly conversations = computed(() =>
    [...this._conversations()].sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
  );

  saveConversation(id: UUID, title: string, messages: unknown[]) {
    const teacherId = this.supabase.teacherId;
    if (!teacherId) return;
    const now = new Date().toISOString();
    const existing = this._conversations().find((c) => c.id === id);
    const conversation: AssistantConversation = {
      id,
      teacher_id: teacherId,
      title: title.slice(0, 80),
      messages,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this._conversations.update((list) => [...list.filter((c) => c.id !== id), conversation]);
    this.persist(() => this.repository.saveConversation(conversation));
  }

  deleteConversation(id: UUID) {
    this._conversations.update((list) => list.filter((c) => c.id !== id));
    this.persist(() => this.repository.deleteConversations([id]));
  }

  private readonly _messageTemplates = signal<MessageTemplate[]>([]);
  readonly messageTemplates = this._messageTemplates.asReadonly();

  saveMessageTemplate(slot: number, title: string, body: string) {
    const teacherId = this.supabase.teacherId;
    if (!teacherId) return;
    const now = new Date().toISOString();
    const existing = this._messageTemplates().find((t) => t.slot === slot);
    const template: MessageTemplate = {
      id: existing?.id ?? newId(),
      teacher_id: teacherId,
      slot,
      title: title.trim() || `תבנית ${slot}`,
      body,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this._messageTemplates.update((list) => [...list.filter((t) => t.slot !== slot), template]);
    this.persist(() => this.repository.saveMessageTemplate(template));
  }

  /**
   * Her course, or null before she has made one.
   *
   * Nullable on purpose rather than standing in with a placeholder: a
   * placeholder course would be shown, written to and reasoned about exactly
   * as a real one, and every screen would have to know which it was holding
   * without being told. Null makes "there is no course yet" a state the
   * compiler asks about at each of the fourteen places that care.
   *
   * Folder ids come from the persisted map when set, else from the record.
   */
  /** Every course, newest year first, for the picker. */
  readonly courses = computed(() =>
    [...this._courses()].sort(
      (a, b) => b.year.localeCompare(a.year) || a.name.localeCompare(b.name),
    ),
  );

  /**
   * The course she is working in.
   *
   * Falls back to the first rather than to nothing: an account with courses
   * but no selection is one keystroke from looking like an account with no
   * courses at all, and the screens below read `course()` as "is she set up".
   */
  private readonly _course = computed<Course | null>(() => {
    const selected = this._selectedYear();
    const all = selected
      ? this.courses().filter((c) => yearKey(c.year) === yearKey(selected))
      : this.courses();
    const picked = all.find((c) => c.id === this._selectedCourseId());
    return picked ?? all[0] ?? null;
  });

  /** The course's first task: where a paper goes when no task was chosen. */
  private readonly _assignment = computed<Assignment | null>(() => {
    const course = this._course();
    return course ? (this.assignmentsOf(course.id)[0] ?? null) : null;
  });

  /** The year everything on screen belongs to. */
  readonly year = computed(
    () => this._selectedYear() ?? this._course()?.year ?? currentYearLabel(),
  );

  /** Years to choose from: the usual span, plus any she already has courses in. */
  readonly years = computed(() => {
    const byKey = new Map(yearChoices().map((y) => [yearKey(y), y]));
    for (const course of this._courses()) {
      if (!byKey.has(yearKey(course.year))) byKey.set(yearKey(course.year), course.year);
    }
    return [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b, 'he')).map(([, y]) => y);
  });

  readonly coursesInYear = computed(() =>
    this.courses().filter((c) => yearKey(c.year) === yearKey(this.year())),
  );

  /** Papers of the course on screen: what every work list shows. */
  readonly courseSubmissions = computed(() => {
    const course = this._course();
    if (!course) return [];
    const tasks = new Set(this.assignmentsOf(course.id).map((a) => a.id));
    return this._submissions().filter((p) => tasks.has(p.assignment_id));
  });

  /** This course's tasks, in order. */
  readonly tasks = computed(() => {
    const course = this._course();
    return course ? this.assignmentsOf(course.id) : [];
  });

  assignmentsOf(courseId: UUID): Assignment[] {
    return this._assignments()
      .filter((a) => a.course_id === courseId)
      .sort(
        (a, b) =>
          (a.sort_order ?? Number.MAX_SAFE_INTEGER) - (b.sort_order ?? Number.MAX_SAFE_INTEGER) ||
          a.created_at.localeCompare(b.created_at),
      );
  }

  assignmentById(id: UUID): Assignment | null {
    return this._assignments().find((a) => a.id === id) ?? null;
  }

  /**
   * Who belongs to a course: enrolled, or has a paper in it.
   *
   * The papers count because students who arrived through Drive before
   * enrollment existed have no enrollment row, and their work must not vanish.
   */
  studentsIn(courseId: UUID): Student[] {
    const tasks = new Set(this.assignmentsOf(courseId).map((a) => a.id));
    const ids = new Set(
      this._courseStudents()
        .filter((l) => l.course_id === courseId)
        .map((l) => l.student_id),
    );
    for (const paper of this._submissions()) {
      if (tasks.has(paper.assignment_id)) ids.add(paper.student_id);
    }
    return this._students().filter((s) => ids.has(s.id));
  }

  /** Students in no course and with no paper: the way into the new structure. */
  readonly unplacedStudents = computed(() => {
    const enrolled = new Set(this._courseStudents().map((l) => l.student_id));
    const withPaper = new Set(this._submissions().map((p) => p.student_id));
    return this._students().filter((s) => !enrolled.has(s.id) && !withPaper.has(s.id));
  });

  private keepCategories() {
    const held = new Set(this._gradingCategories().map((c) => c.id));
    this.categoryHistory = [
      ...this.categoryHistory.filter((c) => !held.has(c.id)),
      ...this._gradingCategories(),
    ];
  }

  /** The form follows the course: it was loaded once and never changed before. */
  private showCategories() {
    const course = this._course();
    if (!course) {
      this._gradingCategories.set([]);
      return;
    }
    const hadAny = this.categoryHistory.some((c) => c.course_id === course.id);
    this._gradingCategories.set(buildCategories(course.id, this.categoryHistory));
    if (!hadAny) this.persistGradingCategories();
  }

  /** Everything below the top bar follows this. Remembered in this browser. */
  selectYear(year: string) {
    this.keepCategories();
    this._selectedYear.set(year);
    this._selectedCourseId.set(null);
    this.showCategories();
    try {
      localStorage.setItem(YEAR_KEY, year);
    } catch {
      // Blocked storage: the choice simply lasts for this visit.
    }
  }

  readonly course = computed<Course | null>(() => {
    const course = this._course();
    if (!course) return null;
    return { ...course, drive_folder_id: this.folders()[course.id] ?? course.drive_folder_id };
  });

  readonly assignment = computed<Assignment | null>(() => {
    const assignment = this._assignment();
    if (!assignment) return null;
    return {
      ...assignment,
      drive_folder_id: this.folders()[assignment.id] ?? assignment.drive_folder_id,
    };
  });

  /**
   * How gently the drafted comments are put, for this course.
   *
   * Register only. Nothing downstream treats it as permission to leave a
   * finding out — the prompt is explicit about that, because a gentle setting
   * that quietly dropped a missing citation would hand her a review softened
   * by hiding half of it, and nothing on screen would say so.
   */
  setCommentTone(tone: CommentTone) {
    const course = this._course();
    if (!course || course.comment_tone === tone) return;

    const written: Course = { ...course, comment_tone: tone, updated_at: new Date().toISOString() };
    this._courses.update((list) => list.map((c) => (c.id === written.id ? written : c)));
    this.persist(() => this.repository.saveCourse(written));
  }

  /**
   * Switch to another course, or another year of the same one.
   *
   * Ignores an id she does not own rather than blanking the screen — a stale
   * link or a course she has since deleted should leave her where she was.
   */
  selectCourse(id: UUID) {
    const course = this._courses().find((c) => c.id === id);
    if (!course) return;
    this.keepCategories();
    this._selectedYear.set(course.year);
    this._selectedCourseId.set(id);
    this.showCategories();
  }

  /** True once she has a course. Everything else waits on it. */
  readonly hasCourse = computed(() => !!this._course());
  /** True once there is an assignment for work to attach to. */
  readonly hasAssignment = computed(() => !!this._assignment());

  /** Every criterion score on one submission. */
  criterionScores(submissionId: UUID): GradingCriterionScore[] {
    return this._criterionScores().filter((s) => s.submission_id === submissionId);
  }

  /**
   * Records what the model scored, and leaves her alone.
   *
   * Two rules, and both are refusals.
   *
   * A criterion she has touched is never overwritten. Her hand on a score is
   * the end of the conversation about it — a generated number replacing hers
   * on the next resubmission would undo a decision she made deliberately, and
   * she would have no way to know it had happened.
   *
   * And `previous_points` is only moved when the score actually changes, so
   * "עלה ב־3" survives a re-run that produced the same number. A round that
   * re-scored everything identically would otherwise wipe every delta on the
   * form and report no progress at all.
   */
  applyCriterionScores(
    submissionId: UUID,
    roundNumber: number,
    scored: readonly {
      categoryId: UUID;
      points: number | null;
      note: string;
      rationale: string;
    }[],
  ): number {
    if (!scored.length) return 0;

    const now = new Date().toISOString();
    const existing = new Map(
      this._criterionScores()
        .filter((s) => s.submission_id === submissionId)
        .map((s) => [s.category_id, s]),
    );

    const written: GradingCriterionScore[] = [];

    for (const item of scored) {
      const before = existing.get(item.categoryId);
      if (before?.edited_by_teacher) continue;

      const moved = !before || before.points !== item.points;

      written.push({
        id: before?.id ?? derivedId('criterion-score', `${submissionId}:${item.categoryId}`),
        submission_id: submissionId,
        category_id: item.categoryId,
        points: item.points,
        previous_points: moved ? (before?.points ?? null) : (before?.previous_points ?? null),
        // Provisional until she settles it. Nothing generated is ever final.
        status: 'draft',
        change_note: item.note,
        rationale: item.rationale || null,
        // Never touched by a generated pass. It is hers, and a re-run that
        // silently dropped her reply would be the worst kind of data loss:
        // invisible, and only noticed when she looks for what she wrote.
        // Never touched by a generated pass. The argument is hers and its,
        // and a re-run that silently dropped it would be invisible loss.
        discussion: before?.discussion ?? [],
        // Recorded against the score it was written for, so an explanation
        // cannot silently outlive the number it explains.
        rationale_points: item.points,
        round_number: roundNumber,
        origin: 'ai',
        edited_by_teacher: false,
        scored_at: now,
        created_at: before?.created_at ?? now,
        updated_at: now,
      });
    }

    if (!written.length) return 0;

    const ids = new Set(written.map((w) => w.id));
    this._criterionScores.update((list) => [...list.filter((s) => !ids.has(s.id)), ...written]);
    for (const row of written) this.persist(() => this.repository.saveCriterionScore(row));

    return written.length;
  }

  /**
   * Her score on a criterion, which settles it.
   *
   * Marked `edited_by_teacher` so no later generation touches it again, and
   * `final` because a number she typed is not a draft of anything.
   */
  setCriterionScore(submissionId: UUID, categoryId: UUID, points: number | null, note?: string) {
    const now = new Date().toISOString();
    const before = this._criterionScores().find(
      (s) => s.submission_id === submissionId && s.category_id === categoryId,
    );

    const written: GradingCriterionScore = {
      id: before?.id ?? derivedId('criterion-score', `${submissionId}:${categoryId}`),
      submission_id: submissionId,
      category_id: categoryId,
      points,
      previous_points:
        before && before.points !== points ? before.points : (before?.previous_points ?? null),
      status: 'final',
      change_note: note ?? before?.change_note ?? null,
      /**
       * Kept, but not re-pointed at her number.
       *
       * The explanation was written for whatever the model scored. Leaving
       * `rationale_points` where it was is what lets the screen say "this was
       * written for 5" under a 7 she typed, rather than presenting the
       * model's reasoning as though it justified her judgement.
       */
      rationale: before?.rationale ?? null,
      rationale_points: before?.rationale_points ?? null,
      discussion: before?.discussion ?? [],
      round_number: before?.round_number ?? 1,
      origin: 'teacher',
      edited_by_teacher: true,
      scored_at: now,
      created_at: before?.created_at ?? now,
      updated_at: now,
    };

    this._criterionScores.update((list) => [...list.filter((s) => s.id !== written.id), written]);
    this.persist(() => this.repository.saveCriterionScore(written));
  }

  /**
   * Adds one turn to the argument over a criterion.
   *
   * The thread is the record of how the mark was arrived at, so turns are
   * appended and never rewritten: an exchange she can edit after the fact is
   * not evidence of anything. `points` is stamped on the turns that moved the
   * score, which is what makes it readable a month later — not just who said
   * what, but which sentence changed the number.
   */
  addDiscussionTurn(
    submissionId: UUID,
    categoryId: UUID,
    turn: { role: 'teacher' | 'model'; text: string; points?: number | null },
  ) {
    const text = turn.text.trim();
    if (!text) return;

    const now = new Date().toISOString();
    const before = this._criterionScores().find(
      (s) => s.submission_id === submissionId && s.category_id === categoryId,
    );

    const entry: DiscussionTurn = {
      role: turn.role,
      text,
      at: now,
      ...(turn.points === undefined ? {} : { points: turn.points }),
    };

    const written: GradingCriterionScore = before
      ? { ...before, discussion: [...before.discussion, entry], updated_at: now }
      : {
          id: derivedId('criterion-score', `${submissionId}:${categoryId}`),
          submission_id: submissionId,
          category_id: categoryId,
          points: null,
          previous_points: null,
          status: 'draft',
          change_note: null,
          rationale: null,
          rationale_points: null,
          discussion: [entry],
          round_number: 1,
          /**
           * Origin stays with whoever scored it. Arguing about a drafted score
           * does not make the number hers, and marking it `teacher` here would
           * tell the next generated pass to leave it alone — quietly freezing
           * a score she only commented on.
           */
          origin: 'teacher',
          edited_by_teacher: false,
          scored_at: now,
          created_at: now,
          updated_at: now,
        };

    this._criterionScores.update((list) => [...list.filter((s) => s.id !== written.id), written]);
    this.persist(() => this.repository.saveCriterionScore(written));
  }

  /** Clears the whole exchange, for one she would rather start again. */
  clearDiscussion(submissionId: UUID, categoryId: UUID) {
    const before = this._criterionScores().find(
      (s) => s.submission_id === submissionId && s.category_id === categoryId,
    );
    if (!before?.discussion.length) return;

    const written = { ...before, discussion: [], updated_at: new Date().toISOString() };
    this._criterionScores.update((list) => [...list.filter((s) => s.id !== written.id), written]);
    this.persist(() => this.repository.saveCriterionScore(written));
  }

  /**
   * Records the model's answer to her objection, and any score it revised.
   *
   * The revised score is applied here rather than left for her to copy across,
   * but it is written as a draft and attributed to the model — she asked it to
   * reconsider, not to decide. A score she had already set by hand is left
   * alone entirely: she overrode it once, and a negotiation is not a licence
   * to overwrite her judgement.
   */
  applyCriterionReply(
    submissionId: UUID,
    categoryId: UUID,
    answer: { reply: string; points: number | null; rationale: string },
  ) {
    const before = this._criterionScores().find(
      (s) => s.submission_id === submissionId && s.category_id === categoryId,
    );
    if (!before) return;

    const hers = before.edited_by_teacher;
    const points = hers ? before.points : answer.points;
    const moved = points !== before.points;
    const now = new Date().toISOString();

    const written: GradingCriterionScore = {
      ...before,
      points,
      previous_points: moved ? before.points : before.previous_points,
      discussion: [
        ...before.discussion,
        {
          role: 'model' as const,
          text: answer.reply,
          at: now,
          // Stamped only when it actually moved the mark, so the thread shows
          // which sentence changed the number rather than implying every one did.
          ...(points === before.points ? {} : { points }),
        },
      ],
      // The rationale follows the score it explains. Where her number stands,
      // so does the reasoning that was written for it.
      rationale: hers ? before.rationale : answer.rationale || before.rationale,
      rationale_points: hers ? before.rationale_points : points,
      status: hers ? before.status : 'draft',
      scored_at: now,
      updated_at: now,
    };

    this._criterionScores.update((list) => [...list.filter((s) => s.id !== written.id), written]);
    this.persist(() => this.repository.saveCriterionScore(written));
  }

  // -- rule groups -----------------------------------------------------------

  /** The current course's rule groups, in her order. */
  readonly ruleGroups = computed<RuleGroupInfo[]>(() => {
    const own = this._course()?.rule_groups;
    return own?.length ? own : [...DEFAULT_RULE_GROUPS];
  });

  private writeRuleGroups(groups: RuleGroupInfo[]) {
    const course = this._course();
    if (!course) return;
    const written: Course = { ...course, rule_groups: groups, updated_at: new Date().toISOString() };
    this._courses.update((list) => list.map((c) => (c.id === written.id ? written : c)));
    this.persist(() => this.repository.saveCourse(written));
  }

  /** False when the name is empty or another group already has it. */
  renameRuleGroup(key: RuleGroup, title: string): boolean {
    const name = title.trim();
    const groups = this.ruleGroups();
    if (!name || groups.some((g) => g.key !== key && g.title === name)) return false;
    this.writeRuleGroups(groups.map((g) => (g.key === key ? { ...g, title: name } : g)));
    return true;
  }

  /** A new, empty group at the end. Null when the name is empty or taken. */
  addRuleGroup(title: string): RuleGroupInfo | null {
    const name = title.trim();
    const groups = this.ruleGroups();
    if (!this._course() || !name || groups.some((g) => g.title === name)) return null;
    const group = { key: newId(), title: name };
    this.writeRuleGroups([...groups, group]);
    return group;
  }

  /** Removes a group that holds no rules. The last group always stays. */
  removeRuleGroup(key: RuleGroup): boolean {
    const groups = this.ruleGroups();
    const inUse = this.courseRules().some(
      (r) => r.origin === 'teacher' && (r.rule_group ?? 'own') === key,
    );
    if (inUse || groups.length < 2 || !groups.some((g) => g.key === key)) return false;
    this.writeRuleGroups(groups.filter((g) => g.key !== key));
    return true;
  }

  // -- a rubric per task -----------------------------------------------------

  /** The task's own rubric, in her order. Empty when it has none. */
  stageRubric(assignmentId: UUID): GradingFormCategory[] {
    return this._stageCriteria()
      .filter((c) => c.assignment_id === assignmentId && c.active)
      .sort((a, b) => a.sort_order - b.sort_order);
  }

  /**
   * What a paper of this task is scored on: the sections of her one course
   * rubric that the stage is about.
   *
   * It used to be a hundred-point rubric per stage. She turned that down: "לא
   * ממש ניתן לתת ציון על כל שלב, כי שלב בנוי על שלב, ולפעמים חלק מסוים נבחן
   * יותר מפעם אחת". So every stage is scored on the same rubric, on the
   * sections it covers, each out of what that section is worth; the last
   * stage, the full paper, on all of it. The per-stage lists stay on record
   * and are no longer scored against.
   */
  rubricFor(assignmentId: UUID | null | undefined): GradingFormCategory[] {
    const task = assignmentId ? this.assignmentById(assignmentId) : null;
    const rubric = this._gradingCategories().filter(
      (c) => c.active && (!task || c.course_id === task.course_id),
    );
    if (!task) return rubric;

    const tasks = this.assignmentsOf(task.course_id);
    const isLast = tasks[tasks.length - 1]?.id === task.id;
    return sectionsForStage(
      rubric.map((category) => ({ category, key: criterionKey(category) })),
      task.title,
      isLast,
    ).map((entry) => entry.category);
  }

  /**
   * A student's one form in a course: every section of the rubric at the score
   * it stands at now, across all her papers, and the total once all are in.
   *
   * The one grade there is. A stage has no grade of its own: it scores its
   * sections, and a section checked again later takes the later score.
   */
  formStanding(studentId: UUID, courseId: UUID): FormStanding {
    const tasks = this.assignmentsOf(courseId);
    const ids = new Set(tasks.map((t) => t.id));
    const hers = this._submissions().filter(
      (p) => p.student_id === studentId && ids.has(p.assignment_id),
    );
    const paperIds = new Set(hers.map((p) => p.id));
    const scores = standingScores(
      tasks.map((t) => ({
        title: t.title,
        paperId: hers.find((p) => p.assignment_id === t.id)?.id ?? null,
      })),
      this._criterionScores().filter((sc) => paperIds.has(sc.submission_id)),
    );

    const rows = this._gradingCategories()
      .filter((c) => c.active && c.course_id === courseId && c.max_points !== null)
      .map((c) => ({
        id: c.id,
        key: criterionKey(c),
        name: c.name,
        section: c.section,
        manual: c.manual_only,
        maxPoints: c.max_points as number,
        now: scores.get(c.id) ?? null,
      }));
    const open = rows.filter((r) => !r.now).length;
    const points = rows.reduce((sum, r) => sum + (r.now?.points ?? 0), 0);
    const outOf = rows.reduce((sum, r) => sum + r.maxPoints, 0);
    return {
      rows,
      open,
      points,
      outOf,
      percent: rows.length && !open && outOf ? Math.round((points / outOf) * 1000) / 10 : null,
      several: tasks.length > 1,
    };
  }

  /** The points a paper has so far against its rubric, or null before any score. */
  paperScore(submissionId: UUID): { points: number; outOf: number } | null {
    const paper = this._submissions().find((p) => p.id === submissionId);
    if (!paper) return null;
    const scores = new Map(
      this._criterionScores()
        .filter((s) => s.submission_id === submissionId && s.points !== null)
        .map((s) => [s.category_id, s.points as number]),
    );
    let points = 0;
    let outOf = 0;
    for (const criterion of this.rubricFor(paper.assignment_id)) {
      const got = scores.get(criterion.id);
      if (got === undefined || criterion.max_points === null) continue;
      points += got;
      outOf += criterion.max_points;
    }
    return outOf ? { points, outOf } : null;
  }

  private writeStageCriterion(criterion: GradingFormCategory) {
    this._stageCriteria.update((list) => [
      ...list.filter((c) => c.id !== criterion.id),
      criterion,
    ]);
    this.categoryHistory = [
      ...this.categoryHistory.filter((c) => c.id !== criterion.id),
      criterion,
    ];
    this.persist(() => this.repository.saveGradingCategory(criterion));
  }

  /** Adds a line to a task's rubric. Null when the name is empty or the task is unknown. */
  addStageCriterion(assignmentId: UUID, name: string, points: number): GradingFormCategory | null {
    const task = this.assignmentById(assignmentId);
    const title = name.trim();
    if (!task || !title) return null;
    const now = new Date().toISOString();
    const criterion: GradingFormCategory = {
      id: newId(),
      course_id: task.course_id,
      assignment_id: assignmentId,
      name: title,
      description: null,
      origin: 'teacher',
      section: task.title,
      max_points: clampPoints(points),
      manual_only: false,
      sort_order: this.stageRubric(assignmentId).length,
      active: true,
      created_at: now,
      updated_at: now,
    };
    this.writeStageCriterion(criterion);
    return criterion;
  }

  /** Changes a line's wording or its points. False when the name would be left empty. */
  editStageCriterion(id: UUID, change: { name?: string; points?: number }): boolean {
    const before = this._stageCriteria().find((c) => c.id === id);
    if (!before) return false;
    const name = change.name === undefined ? before.name : change.name.trim();
    if (!name) return false;
    this.writeStageCriterion({
      ...before,
      name,
      max_points: change.points === undefined ? before.max_points : clampPoints(change.points),
      updated_at: new Date().toISOString(),
    });
    return true;
  }

  /** Takes a line off the rubric. Kept on record, so scores already given are not lost. */
  removeStageCriterion(id: UUID) {
    const before = this._stageCriteria().find((c) => c.id === id);
    if (!before) return;
    this.writeStageCriterion({ ...before, active: false, updated_at: new Date().toISOString() });
  }

  /**
   * Loads the proposed rubric into every task of the current course that is a
   * stage of the seminar map and has no rubric of its own yet. Returns how
   * many tasks got one. Tasks she already wrote a rubric for are left alone.
   */
  applyProposedRubrics(): number {
    const course = this._course();
    if (!course) return 0;
    const now = new Date().toISOString();
    let filled = 0;
    for (const task of this.assignmentsOf(course.id)) {
      const lines = proposedRubricFor(task.title);
      if (!lines.length || this.stageRubric(task.id).length) continue;
      lines.forEach((line, index) =>
        this.writeStageCriterion({
          id: derivedId('grading-category', `${task.id}:proposed:${index}`),
          course_id: course.id,
          assignment_id: task.id,
          name: line.name,
          // Where the line comes from in the supervisor's rubric, for her to see.
          description: line.source,
          origin: 'imported',
          section: task.title,
          max_points: line.points,
          manual_only: false,
          sort_order: index,
          active: true,
          created_at: now,
          updated_at: now,
        }),
      );
      filled += 1;
    }
    return filled;
  }

  /** Courses, other than the current one, that have at least one task rubric to copy from. */
  readonly coursesWithStageRubrics = computed(() => {
    const current = this._course()?.id;
    const has = new Set(
      this._stageCriteria()
        .filter((c) => c.active)
        .map((c) => c.course_id),
    );
    return this._courses().filter((c) => c.id !== current && has.has(c.id));
  });

  /**
   * Copies another course's task rubrics into the current course, task by
   * task. Tasks are paired by name, and by position when the names differ. A
   * task here that already has a rubric keeps it. Returns how many were copied.
   */
  copyStageRubrics(fromCourseId: UUID): number {
    const course = this._course();
    if (!course || course.id === fromCourseId) return 0;
    const from = this.assignmentsOf(fromCourseId);
    const to = this.assignmentsOf(course.id);
    const now = new Date().toISOString();
    let copied = 0;

    to.forEach((task, index) => {
      if (this.stageRubric(task.id).length) return;
      const source =
        from.find((t) => normaliseName(t.title) === normaliseName(task.title)) ?? from[index];
      const lines = source ? this.stageRubric(source.id) : [];
      if (!lines.length) return;
      for (const line of lines) {
        this.writeStageCriterion({
          ...line,
          id: derivedId('grading-category', `${task.id}:${line.id}`),
          course_id: course.id,
          assignment_id: task.id,
          section: task.title,
          created_at: now,
          updated_at: now,
        });
      }
      copied += 1;
    });
    return copied;
  }

  /**
   * Marks a criterion as one only she may score.
   *
   * Her 2.2 and 4.2 are hers permanently. Recorded rather than inferred: her
   * rubric is not the only rubric, and the next teacher's 2.2 is something
   * else entirely.
   */
  setCategoryManualOnly(id: UUID, manualOnly: boolean) {
    let written: GradingFormCategory | undefined;
    this._gradingCategories.update((list) =>
      list.map((c) => {
        if (c.id !== id || c.manual_only === manualOnly) return c;
        written = { ...c, manual_only: manualOnly, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveGradingCategory(written!));
  }

  /** She decides whether a round carries scores, overriding the estimate. */
  setRoundScoring(roundId: UUID, scoring: ScoringMode | null) {
    let written: SubmissionRound | undefined;
    this._rounds.update((list) =>
      list.map((r) => {
        if (r.id !== roundId || r.scoring === scoring) return r;
        written = { ...r, scoring, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveRound(written!));
  }

  /**
   * The authorities she defers to.
   *
   * Stored as course materials of kind `reference`, because that is what they
   * are and the table already holds them — a source with a URL needed no new
   * table, no migration and no third RLS policy to keep in step.
   */
  readonly sources = computed(() =>
    // The scoped list, so a source she marked global reaches the model in
    // every course rather than only the one she added it in.
    this.courseMaterials().filter((m) => m.kind === 'reference' && m.active),
  );

  /**
   * Student Drive accounts she has confirmed.
   *
   * The whole input to the shared-with-me query: Margin asks Drive for
   * documents owned by these addresses and by nobody else, so an ordinary sync
   * never enumerates the rest of what has been shared with her. It is also
   * what makes a sync possible with no folder chosen at all.
   */
  readonly confirmedDriveAccounts = computed(() =>
    this._students()
      .map((s) => s.drive_account_email?.trim().toLowerCase())
      .filter((email): email is string => !!email),
  );

  /** The folder the sync actually watches: the assignment's, else the course's. */
  readonly watchedFolderId = computed(
    () => this.assignment()?.drive_folder_id ?? this.course()?.drive_folder_id ?? null,
  );

  readonly liveAnnotations = computed(() =>
    this._annotations().filter((a) => a.status !== 'dismissed'),
  );

  /**
   * Loads durable records over the seeded ones.
   *
   * Persisted records win by id, so review work done on a seeded submission
   * survives a reload just as work on a synced one does. Called once at
   * startup, before the first screen renders.
   */
  async hydrate(): Promise<void> {
    let snapshot: PersistedSnapshot;
    try {
      snapshot = await this.loadPastTokenSkew();
    } catch (error) {
      // Nothing loaded means the screens are about to show seeded records.
      // She has to be told, or she reads a demonstration course as her own.
      this.noteFailure('load', error);
      this._hydrated.set(true);
      return;
    }

    this.applySnapshot(snapshot);
    /**
     * An account that predates this, or one whose headings were only ever
     * derived. Writing them is an upsert of rows it may already have.
     */
    if (this.supabase.teacherId && this._course()) this.persistGradingCategories();

    // Reached only when the load came back — the catch above returns early.
    this._loadedHers.set(true);

    // "Last synced" is not its own record — it is simply the most recent one
    // stamped on a submission, so it comes back with them.
    const latest = snapshot.submissions
      .map((s) => s.last_synced_at)
      .filter((at): at is string => !!at)
      .sort()
      .at(-1);
    if (latest) this._sync.update((state) => ({ ...state, last_synced_at: latest }));

    this._hydrated.set(true);
  }

  /**
   * Puts a loaded set of records on screen.
   *
   * Extracted from `hydrate` because it is also how a test installs fixtures:
   * the demonstration records that used to be the app's starting state are now
   * a fixture module nothing in `src/app` imports, and a spec that wants them
   * hands them through this same path rather than through a door of its own.
   * One code path, so a test cannot pass against rules the app does not use.
   */
  applySnapshot(snapshot: PersistedSnapshot): void {
    // All of them, not the first. Keeping only one was what made the app
    // single-course: the other rows were loaded and then thrown away.
    if (snapshot.courses.length) this._courses.set(snapshot.courses);
    this._assignments.update((list) => mergeById(list, snapshot.assignments));
    if (snapshot.students.length) this._students.set(snapshot.students);
    // `?? []`: a snapshot stored before enrollment existed has no array.
    this._courseStudents.update((list) => mergeById(list, snapshot.courseStudents ?? []));
    if (snapshot.courseRules.length) this._courseRules.set(snapshot.courseRules);
    if (snapshot.courseMaterials.length) this._courseMaterials.set(snapshot.courseMaterials);

    this._submissions.update((list) => mergeById(list, snapshot.submissions));
    this._rounds.update((list) => mergeById(list, snapshot.rounds));

    /**
     * A round that has been written to owns its comments outright: whatever is
     * persisted for it is the whole set. Merging by id instead would make a
     * comment un-removable — a drafted batch that replaced them would come
     * back alongside them on the next load, and a discarded batch would
     * resurrect them.
     */
    const rewrittenRounds = new Set(snapshot.rounds.map((r) => r.id));
    this._annotations.update((list) =>
      mergeById(
        list.filter((a) => !rewrittenRounds.has(a.round_id)),
        snapshot.annotations,
      ),
    );

    // Merged by id: a decision she made stands on its own.
    this._feedbackLogs.update((list) => mergeById(list, snapshot.feedbackLogs));
    this._styleExamples.update((list) => mergeById(list, snapshot.styleExamples));
    this._messageTemplates.update((list) => mergeById(list, snapshot.messageTemplates ?? []));
    this._conversations.update((list) => mergeById(list, snapshot.assistantConversations ?? []));

    // The grading form's headings come from her own past years when there are
    // any; `buildCategories` falls back to the starting set only for a course
    // with no history at all.
    const courseId = this._course()?.id;
    this.categoryHistory = snapshot.gradingCategories;
    this._stageCriteria.set(snapshot.gradingCategories.filter((c) => !!c.assignment_id));
    this._gradingCategories.set(
      courseId ? buildCategories(courseId, snapshot.gradingCategories) : [],
    );
    this._gradingEntries.set(snapshot.gradingEntries);
    this._criterionScores.set(snapshot.criterionScores);
    this._studentForms.set(snapshot.studentForms);
    this._studentEmails.set(snapshot.studentEmails);
    this._reliabilityChecks.set(snapshot.reliabilityChecks);

    this.folders.set(snapshot.driveFolders);
  }

  /**
   * Loads, retrying once past a token that is momentarily too new.
   *
   * `JWT issued at future` is not a fault in her account or her clock — it is
   * a race inside Supabase, between the service that mints the token and the
   * one that validates it. A fraction of a second apart is enough, and it
   * clears immediately.
   *
   * Worth retrying rather than reporting because of what giving up costs:
   * hydration falls back to the seeded demonstration course, every screen then
   * shows records that are not hers, and the first thing she touches is
   * refused by RLS for an unrelated-looking reason. One retry avoids the whole
   * cascade; a second failure is reported, because then it is not a race.
   */
  private async loadPastTokenSkew(): Promise<PersistedSnapshot> {
    try {
      return await this.repository.load();
    } catch (error) {
      if (!isTokenTooNew(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, TOKEN_SKEW_RETRY_MS));
      return this.repository.load();
    }
  }

  // -- the things she makes -------------------------------------------------

  /**
   * Her course. The first thing that has to exist.
   *
   * Written immediately rather than held in memory and saved later, because a
   * course that exists only on screen is the exact shape of bug this app spent
   * a phase chasing: everything else carries a foreign key to it, and RLS
   * checks like `owns_submission` are `exists` clauses, so a parent that was
   * never written reads as a permissions error rather than as an absence.
   *
   * Refused when nobody is signed in. `courses_owner` compares `teacher_id` to
   * `auth.uid()`, so a course minted without her id is refused by Postgres —
   * and it would sit on screen looking saved, because writes are
   * fire-and-forget.
   */
  createCourse(
    name: string,
    year: string,
    seminar: { isSeminar: boolean; asksQuestion: boolean } = { isSeminar: false, asksQuestion: false },
  ): Course | null {
    const teacherId = this.supabase.teacherId;
    if (!teacherId) return null;

    const title = name.trim();
    const term = year.trim();
    if (!title || !term) return null;

    const now = new Date().toISOString();
    const course: Course = {
      id: newId(),
      teacher_id: teacherId,
      name: title,
      year: term,
      description: null,
      drive_course_folder_id: null,
      drive_folder_id: null,
      grade_weights: null,
      // The middle setting. A new course has told us nothing about its
      // students yet, and guessing at gentle or blunt is guessing about them.
      comment_tone: 'balanced',
      is_seminar: seminar.isSeminar,
      asks_research_question: seminar.isSeminar && seminar.asksQuestion,
      archived: false,
      created_at: now,
      updated_at: now,
    };

    this._courses.update((list) => [...list.filter((c) => c.id !== course.id), course]);
    this.keepCategories();
    // A course she just created is the one she wants to be looking at.
    this._selectedYear.set(course.year);
    this._selectedCourseId.set(course.id);
    this.persist(() => this.repository.saveCourse(course));
    // The course row is enqueued first, so the headings that point at it
    // cannot reach Postgres before their parent.
    this.persistGradingCategories();
    return course;
  }

  /**
   * Copies what she ticked from another course into a new one.
   *
   * Copies, with new ids: this year's edits must not rewrite last year. The
   * grading form's headings come from the database because the store only holds
   * the current course's.
   */
  async carryOver(
    fromId: UUID,
    toId: UUID,
    choice: { ruleIds: readonly UUID[]; materialIds: readonly UUID[]; gradingForm: boolean },
  ): Promise<{ rules: number; materials: number; gradingForm: boolean }> {
    const from = this._courses().find((c) => c.id === fromId);
    const to = this._courses().find((c) => c.id === toId);
    if (!from || !to) return { rules: 0, materials: 0, gradingForm: false };
    const now = new Date().toISOString();

    const rules = this._courseRules()
      .filter((r) => r.course_id === fromId && choice.ruleIds.includes(r.id))
      .map((r) => ({ ...r, id: newId(), course_id: toId, created_at: now, updated_at: now }));
    this._courseRules.update((list) => [...list, ...rules]);
    for (const row of rules) this.persist(() => this.repository.saveCourseRule(row));

    const materials = this._courseMaterials()
      .filter((m) => m.course_id === fromId && choice.materialIds.includes(m.id))
      .map((m) => ({ ...m, id: newId(), course_id: toId, created_at: now, updated_at: now }));
    this._courseMaterials.update((list) => [...list, ...materials]);
    for (const row of materials) this.persist(() => this.repository.saveCourseMaterial(row));

    let gradingForm = false;
    if (choice.gradingForm) {
      const written: Course = {
        ...to,
        comment_tone: from.comment_tone,
        grade_weights: from.grade_weights,
        updated_at: now,
      };
      this._courses.update((list) => list.map((c) => (c.id === written.id ? written : c)));
      this.persist(() => this.repository.saveCourse(written));

      const headings = (await this.repository.load()).gradingCategories.filter(
        (c) => c.course_id === fromId && c.active && !c.assignment_id,
      );
      if (headings.length) {
        const copied = headings.map((c) => ({
          ...c,
          id: derivedId('grading-category', `${toId}:${c.id}`),
          course_id: toId,
          created_at: now,
          updated_at: now,
        }));
        // The starting set the new course was made with gives way, as it does
        // when she loads a rubric: a course is graded against one form.
        const retired = this._gradingCategories()
          .filter((c) => c.course_id === toId && !copied.some((n) => n.id === c.id))
          .map((c) => ({ ...c, active: false, updated_at: now }));

        if (this._course()?.id === toId) {
          this._gradingCategories.set([...copied, ...retired]);
        }
        for (const row of [...copied, ...retired]) {
          this.persist(() => this.repository.saveGradingCategory(row));
        }
        gradingForm = true;
      }
    }

    return { rules: rules.length, materials: materials.length, gradingForm };
  }

  /** A task of the current course: what papers attach to. */
  createAssignment(title: string, dueDate: string | null = null): Assignment | null {
    const course = this._course();
    const name = title.trim();
    if (!course || !name) return null;

    const now = new Date().toISOString();
    const assignment: Assignment = {
      id: newId(),
      course_id: course.id,
      title: name,
      brief: null,
      due_at: dueDate,
      sort_order: this.assignmentsOf(course.id).length,
      drive_folder_id: null,
      expected_min_words: null,
      archived: false,
      created_at: now,
      updated_at: now,
    };

    this._assignments.update((list) => [...list, assignment]);
    this.persist(() => this.repository.saveAssignment(assignment));
    return assignment;
  }

  updateCourseKind(change: { is_seminar: boolean; asks_research_question: boolean }) {
    const course = this._course();
    if (!course) return;
    const written: Course = {
      ...course,
      ...change,
      asks_research_question: change.is_seminar && change.asks_research_question,
      updated_at: new Date().toISOString(),
    };
    this._courses.update((list) => list.map((c) => (c.id === written.id ? written : c)));
    this.persist(() => this.repository.saveCourse(written));
  }

  researchQuestion(studentId: UUID, courseId: UUID): string | null {
    return (
      this._courseStudents().find((l) => l.student_id === studentId && l.course_id === courseId)
        ?.research_question ?? null
    );
  }

  setResearchQuestion(studentId: UUID, courseId: UUID, text: string) {
    // A student known here only through a paper has no enrollment row yet.
    this.enrollStudent(studentId, [courseId]);
    const link = this._courseStudents().find(
      (l) => l.student_id === studentId && l.course_id === courseId,
    );
    if (!link) return;
    const written = { ...link, research_question: text.trim() || null };
    this._courseStudents.update((list) => list.map((l) => (l.id === written.id ? written : l)));
    this.persist(() => this.repository.saveCourseStudent(written));
  }

  /**
   * Takes a student out of one course, with her papers in it.
   *
   * If that was the only place she appears she is deleted altogether; otherwise
   * she would stay on the books with no way to see or remove her.
   */
  removeFromCourse(studentId: UUID, courseId: UUID) {
    const tasks = new Set(this.assignmentsOf(courseId).map((a) => a.id));
    const papers = this._submissions().filter((p) => p.student_id === studentId);
    const elsewhere =
      this._courseStudents().some((l) => l.student_id === studentId && l.course_id !== courseId) ||
      papers.some((p) => !tasks.has(p.assignment_id));

    if (!elsewhere) {
      this.deleteStudent(studentId);
      return;
    }
    for (const paper of papers.filter((p) => tasks.has(p.assignment_id))) {
      this.deleteSubmission(paper.id);
    }
    this.unenrollStudent(studentId, courseId);
  }

  /** A paper needs a task to attach to, and tasks are optional: make one quietly. */
  ensureAssignment(): Assignment | null {
    return this.assignment() ?? this.createAssignment('עבודה');
  }

  addTask(title: string, dueDate: string | null): Assignment | null {
    const course = this._course();
    if (!course || this.assignmentsOf(course.id).length >= MAX_TASKS) return null;
    return this.createAssignment(title, dueDate);
  }

  /** False when a task would be left with no name. */
  updateTask(id: UUID, change: { title?: string; due?: string | null }): boolean {
    const task = this.assignmentById(id);
    if (!task) return false;
    const title = change.title === undefined ? task.title : change.title.trim();
    if (!title) return false;

    const written: Assignment = {
      ...task,
      title,
      due_at: change.due === undefined ? task.due_at : change.due,
      updated_at: new Date().toISOString(),
    };
    this._assignments.update((list) => list.map((a) => (a.id === id ? written : a)));
    this.persist(() => this.repository.saveAssignment(written));
    return true;
  }

  /**
   * Moves a station one place earlier (-1) or later (+1) in the process.
   * Every station of the course is renumbered, so the order is whole again
   * even where it was stored with gaps or ties.
   */
  moveTask(id: UUID, step: -1 | 1): boolean {
    const tasks = [...this.tasks()];
    const from = tasks.findIndex((t) => t.id === id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= tasks.length) return false;
    [tasks[from], tasks[to]] = [tasks[to], tasks[from]];
    this.writeTaskOrder(tasks.map((t) => t.id));
    return true;
  }

  /** Stores the course's stations in this order; stations not named keep their place after them. */
  private writeTaskOrder(ids: readonly UUID[]) {
    const course = this._course();
    if (!course) return;
    const rest = this.tasks()
      .map((t) => t.id)
      .filter((id) => !ids.includes(id));
    const order = new Map([...ids, ...rest].map((id, index) => [id, index]));
    const now = new Date().toISOString();
    const changed: Assignment[] = [];
    this._assignments.update((list) =>
      list.map((a) => {
        const index = order.get(a.id);
        if (index === undefined || a.course_id !== course.id || a.sort_order === index) return a;
        const written = { ...a, sort_order: index, updated_at: now };
        changed.push(written);
        return written;
      }),
    );
    for (const task of changed) this.persist(() => this.repository.saveAssignment(task));
  }

  /**
   * What a station is made of, as she lists it under its box. Stored one per
   * line in the task's brief, which also tells the AI what the stage is.
   * An empty list is kept as "nothing", not as "the map's default".
   */
  setTaskDetails(id: UUID, details: readonly string[]): boolean {
    const task = this.assignmentById(id);
    if (!task) return false;
    const written: Assignment = {
      ...task,
      brief: details.map((d) => d.trim()).filter(Boolean).join('\n'),
      updated_at: new Date().toISOString(),
    };
    this._assignments.update((list) => list.map((a) => (a.id === id ? written : a)));
    this.persist(() => this.repository.saveAssignment(written));
    return true;
  }

  /**
   * Brings the stages of her map into a course that already has stations.
   *
   * `belongsTo` says, for a station of the course's own, which stage of the
   * map it is: that station takes the stage's name and keeps its papers. The
   * stages still missing are added. Stations that are not on the map, have no
   * papers and were not matched are removed; ones with papers stay, after
   * the map. Then the stations are put in the map's order. Returns how many
   * stages were added.
   */
  applySeminarMap(belongsTo: ReadonlyMap<UUID, string>): number {
    const course = this._course();
    if (!course) return 0;

    for (const [taskId, stage] of belongsTo) {
      if (!stage || mapGap(this.tasks()).missing.every((m) => m !== stage)) continue;
      this.updateTask(taskId, { title: stage });
    }

    const { missing, extra } = mapGap(this.tasks());
    for (const task of extra) {
      if (!this._submissions().some((p) => p.assignment_id === task.id)) this.deleteTask(task.id);
    }
    for (const stage of missing) this.createAssignment(stage, null);

    const tasks = this.tasks();
    const ordered = SEMINAR_STAGES.map((stage) => tasks.find((t) => isSeminarStage(t.title) && sameStage(t.title, stage)))
      .filter((t): t is Assignment => !!t)
      .map((t) => t.id);
    this.writeTaskOrder(ordered);
    return missing.length;
  }

  /** Refused while it has papers: deleting would take students' work with it. */
  deleteTask(id: UUID): boolean {
    if (this._submissions().some((p) => p.assignment_id === id)) return false;
    this._assignments.update((list) => list.filter((a) => a.id !== id));
    this.persist(() => this.repository.deleteAssignments([id]));
    return true;
  }

  /**
   * The grading form's headings, as rows rather than as a calculation.
   *
   * `buildCategories` derives them: her own from past years when there are
   * any, and a starting set when there are none. Deriving is not writing, and
   * that gap was a real bug — a grading entry carries `category_id`, so a
   * heading that existed only in memory failed the foreign key:
   *
   *   insert or update on "grading_form_entries" violates foreign key
   *   constraint "grading_form_entries_category_id_fkey"
   *
   * Provisioning used to write them at startup and no longer exists, so the
   * write moved here, to the two moments a course first has headings: making
   * the course, and loading one that predates this.
   *
   * The ids are derived from the course and the heading's key, so this is an
   * upsert of the same rows every time rather than a second set.
   */
  private persistGradingCategories(): void {
    const course = this._course();
    if (!course || !this.supabase.teacherId) return;

    const categories = buildCategories(course.id, this._gradingCategories());
    this._gradingCategories.set(categories);

    for (const category of categories) {
      this.persist(() => this.repository.saveGradingCategory(category));
    }
  }

  /**
   * A comment she wrote herself, on a sentence she chose.
   *
   * Everything on the review screen until now started as a draft: the model
   * proposed, she accepted, edited or threw away. But a teacher reading a
   * paper notices things the model did not, and having to wait for a draft
   * that will never come — or to edit an unrelated comment into the one she
   * meant — is not a thing she should have to do.
   *
   * `ai_body` stays null, and that is load-bearing: it is what the learning
   * loop compares her wording against, and there is no draft here to compare
   * to. A comment of hers recorded as an "edit" of nothing would teach the
   * model that it wrote something it never wrote.
   *
   * Status is `accepted` rather than `pending`. She wrote it; there is nobody
   * left to approve it.
   */
  addOwnAnnotation(input: {
    submissionId: UUID;
    roundId: UUID;
    anchor: TextAnchor;
    kind: AnnotationKind;
    body: string;
  }): Annotation | null {
    const body = input.body.trim();
    if (!body || !input.anchor.quote.trim()) return null;

    const now = new Date().toISOString();
    const annotation: Annotation = {
      id: newId(),
      submission_id: input.submissionId,
      round_id: input.roundId,
      anchor: input.anchor,
      kind: input.kind,
      body,
      ai_body: null,
      origin: 'teacher',
      edited_by_teacher: false,
      status: 'accepted',
      confidence: null,
      grading_category_id: null,
      resolved_in_round: null,
      // After everything drafted for this round, so hers do not jump the queue
      // in a list she is reading top to bottom.
      sort_order: this._annotations().filter((a) => a.round_id === input.roundId).length,
      posted_comment_id: null,
      posted_at: null,
      marker_number: null,
      created_at: now,
      updated_at: now,
    };

    this._annotations.update((list) => [...list, annotation]);
    this.persist(() => this.repository.saveAnnotation(annotation));
    // Her own note counts toward the grade from the moment she writes it, not
    // from the next time she happens to decide on another one.
    this.rebuildGradingForm(input.submissionId);
    return annotation;
  }

  /**
   * A rule of hers, or a general convention she wants applied.
   *
   * `origin` is the whole distinction and it reaches the prompt: her own rules
   * win over everything else in the knowledge base, and web conventions are
   * background that defers to them. Writing a rule of hers as `web` would
   * quietly demote it.
   */
  addCourseRule(
    kind: CourseRuleKind,
    body: string,
    origin: CourseRuleOrigin,
    /**
     * `'all'` writes it with no course, which is what makes it global.
     *
     * APA is APA everywhere she teaches. Shared rather than copied, so
     * correcting it later corrects it in every course rather than leaving
     * stale duplicates in the ones she was not looking at.
     */
    scope: 'course' | 'all' = 'course',
    group: RuleGroup | null = null,
  ): CourseRule | null {
    const course = this._course();
    const text = body.trim();
    if (!course || !text) return null;
    const teacherId = course.teacher_id;

    const now = new Date().toISOString();
    const rule: CourseRule = {
      id: newId(),
      course_id: scope === 'all' ? null : course.id,
      teacher_id: teacherId,
      kind,
      // The rule is its own title. She writes one sentence, not a heading and
      // a body, and inventing a title from the first few words reads as a
      // record she did not write.
      title: text.slice(0, 60),
      body: text,
      origin,
      rule_group: group,
      source_url: null,
      active: true,
      sort_order: this._courseRules().filter((r) => r.origin === origin).length,
      created_at: now,
      updated_at: now,
    };

    this._courseRules.update((list) => [...list, rule]);
    this.persist(() => this.repository.saveCourseRule(rule));
    return rule;
  }

  /**
   * A file of rules, as rules — one per line.
   *
   * A file is a list she already keeps, and the whole page saved as a single
   * record would reach the prompt as one enormous bullet among a dozen short
   * ones. The model reads that as a single instruction and weighs it as one.
   *
   * So the text is split on its own line breaks. Blank lines go, and so does
   * any leading bullet or numbering she had in the document — `1.`, `-`, `•` —
   * because that is the list's furniture rather than part of the rule.
   */
  addCourseRules(
    kind: CourseRuleKind,
    text: string,
    origin: CourseRuleOrigin,
    scope: 'course' | 'all' = 'course',
    group: RuleGroup | null = null,
  ): number {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-–—•*]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);

    let added = 0;
    for (const line of lines) {
      if (this.addCourseRule(kind, line, origin, scope, group)) added += 1;
    }
    return added;
  }

  /**
   * Reference material the model reads: a syllabus, a model paper, an example
   * of a correction she wrote.
   *
   * `content` is what actually reaches the prompt, which is why it is the
   * field that matters and the file is not kept. A material with a title and
   * no content is a heading the model can do nothing with, so it is refused
   * rather than stored looking complete.
   */
  addCourseMaterial(
    kind: CourseMaterialKind,
    title: string,
    content: string,
    notes?: string,
    /** `'all'` makes it a material every course of hers can see. */
    scope: 'course' | 'all' = 'course',
  ): CourseMaterial | null {
    const course = this._course();
    const name = title.trim();
    const text = content.trim();
    if (!course || !name || !text) return null;
    const teacherId = course.teacher_id;

    const now = new Date().toISOString();
    const material: CourseMaterial = {
      id: newId(),
      course_id: scope === 'all' ? null : course.id,
      teacher_id: teacherId,
      kind,
      title: name,
      notes: notes?.trim() || null,
      content: text,
      drive_file_id: null,
      external_url: null,
      active: true,
      created_at: now,
      updated_at: now,
    };

    this._courseMaterials.update((list) => [...list, material]);
    this.persist(() => this.repository.saveCourseMaterial(material));
    return material;
  }

  /**
   * Switches a rule off without losing it.
   *
   * She was promised she could turn the web conventions off, and a rule she
   * silenced mid-year is a decision she may reverse — while the comments
   * already written under it stay explicable.
   */
  setCourseRuleActive(id: UUID, active: boolean) {
    let written: CourseRule | undefined;
    this._courseRules.update((list) =>
      list.map((r) => {
        if (r.id !== id || r.active === active) return r;
        written = { ...r, active, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveCourseRule(written!));
  }

  /**
   * An authority she wants the drafting to follow.
   *
   * `url` is a pointer for her, not a fetch instruction: nothing in Margin
   * opens it. What reaches the model is the name and whatever she wrote in
   * `notes` — which is why the field beside it asks what to take from the
   * source rather than treating the link as self-explanatory.
   */
  addSource(
    title: string,
    url: string,
    notes: string,
    /** APA applies to every course she teaches, so this one is usually 'all'. */
    scope: 'course' | 'all' = 'course',
  ): CourseMaterial | null {
    const course = this._course();
    const name = title.trim();
    if (!course || !name) return null;
    const teacherId = course.teacher_id;

    const now = new Date().toISOString();
    const source: CourseMaterial = {
      id: newId(),
      course_id: scope === 'all' ? null : course.id,
      teacher_id: teacherId,
      kind: 'reference',
      title: name,
      notes: notes.trim() || null,
      content: null,
      drive_file_id: null,
      external_url: url.trim() || null,
      active: true,
      created_at: now,
      updated_at: now,
    };

    this._courseMaterials.update((list) => [...list, source]);
    this.persist(() => this.repository.saveCourseMaterial(source));
    return source;
  }

  /**
   * Switches a source off without losing it.
   *
   * Deactivated rather than deleted: a source she turns off mid-year is a
   * decision she may reverse, and the comments already written under it stay
   * explicable if the thing they deferred to is still on record.
   */
  /**
   * Rewrites a rule she got wrong.
   *
   * Her rules go into every prompt verbatim, so a typo or half-pasted line is
   * not cosmetic — it is an instruction the model follows. Until now the only
   * remedy was to switch it off and add another, which left the mistake on
   * screen forever beside its replacement.
   */
  editCourseRule(id: UUID, body: string) {
    const text = body.trim();
    if (!text) return;

    let written: CourseRule | undefined;
    this._courseRules.update((list) =>
      list.map((r) => {
        if (r.id !== id || r.body === text) return r;
        written = { ...r, body: text, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveCourseRule(written!));
  }

  /**
   * Removes a rule outright, as distinct from switching it off.
   *
   * Both exist because they mean different things. Off is "not this year";
   * deleted is "this was a mistake", and a mistake she cannot clear sits in
   * the list forever looking like a decision.
   */
  deleteCourseRule(id: UUID) {
    if (!this._courseRules().some((r) => r.id === id)) return;

    this._courseRules.update((list) => list.filter((r) => r.id !== id));
    this.persist(() => this.repository.deleteCourseRules([id]));
  }

  /** Retitles a material, or replaces the text the model reads from it. */
  editCourseMaterial(id: UUID, patch: { title?: string; notes?: string; content?: string }) {
    let written: CourseMaterial | undefined;
    this._courseMaterials.update((list) =>
      list.map((m) => {
        if (m.id !== id) return m;
        written = {
          ...m,
          title: patch.title?.trim() || m.title,
          // Emptied deliberately clears these: a note she has deleted should
          // stop reaching the model, and `|| m.notes` would silently keep it.
          notes: patch.notes === undefined ? m.notes : patch.notes.trim() || null,
          content: patch.content === undefined ? m.content : patch.content.trim() || null,
          updated_at: new Date().toISOString(),
        };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveCourseMaterial(written!));
  }

  /** Removes a material — an example paper, a syllabus, a source — outright. */
  deleteCourseMaterial(id: UUID) {
    if (!this._courseMaterials().some((m) => m.id === id)) return;

    this._courseMaterials.update((list) => list.filter((m) => m.id !== id));
    this.persist(() => this.repository.deleteCourseMaterials([id]));
  }

  setSourceActive(id: UUID, active: boolean) {
    let written: CourseMaterial | undefined;
    this._courseMaterials.update((list) =>
      list.map((m) => {
        if (m.id !== id || m.active === active) return m;
        written = { ...m, active };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveCourseMaterial(written!));
  }

  /**
   * Her rubric, replacing whatever the form was scored against before.
   *
   * The seventeen criteria she actually marks against, with her point values
   * and her numbering, read out of her own document. This is a *replacement*
   * rather than an addition: a course cannot be graded against two rubrics at
   * once, so anything the form previously carried — the starting set, or
   * headings learned from past years — is deactivated rather than left to
   * compete. Deactivated and not deleted, because entries already written
   * against those headings still point at them, and a grade whose heading
   * vanished is unexplainable.
   *
   * Ids derive from the course and her own criterion number, so re-importing
   * the same form updates the same rows. Correcting a point value in Word and
   * importing again therefore fixes the rubric instead of doubling it.
   */
  importRubric(rubric: {
    criteria: readonly { code: string; section: string; name: string; maxPoints: number }[];
    weights: readonly { name: string; percent: number }[];
  }): number {
    const course = this._course();
    if (!course || !rubric.criteria.length) return 0;

    const now = new Date().toISOString();
    const imported: GradingFormCategory[] = rubric.criteria.map((criterion, index) => ({
      id: derivedId('grading-category', `${course.id}:${criterion.code}`),
      course_id: course.id,
      // Her numbering leads, because she refers to criteria by it out loud.
      name: `${criterion.code} ${criterion.name}`,
      description: criterion.section || null,
      origin: 'imported' as const,
      section: criterion.section || null,
      max_points: criterion.maxPoints,
      manual_only: false,
      sort_order: index,
      active: true,
      created_at: now,
      updated_at: now,
    }));

    const importedIds = new Set(imported.map((c) => c.id));
    const retired = this._gradingCategories()
      .filter((c) => c.active && !importedIds.has(c.id))
      .map((c) => ({ ...c, active: false, updated_at: now }));

    this._gradingCategories.set([
      ...imported,
      ...this._gradingCategories()
        .filter((c) => !importedIds.has(c.id))
        .map((c) => retired.find((r) => r.id === c.id) ?? c),
    ]);

    for (const row of [...imported, ...retired]) {
      this.persist(() => this.repository.saveGradingCategory(row));
    }

    if (rubric.weights.length) {
      const weights = rubric.weights.map((w) => ({ name: w.name, percent: w.percent }));
      const written: Course = { ...course, grade_weights: weights, updated_at: now };
      this._courses.update((list) => list.map((c) => (c.id === written.id ? written : c)));
      this.persist(() => this.repository.saveCourse(written));
    }

    return imported.length;
  }

  /**
   * Comments she wrote by hand, years before this app existed.
   *
   * A teacher who has been marking papers for a decade already has what Margin
   * otherwise spends a year learning: hundreds of notes in her own words, in
   * old Word documents. Read back in, each one paired with the sentence it was
   * written about, they are style examples of exactly the kind the drafting
   * prompt already takes — so nothing downstream has to know they came from a
   * file rather than from this year's review screen.
   *
   * The id is derived from the pair's own text, which makes re-importing the
   * same document a no-op instead of a second copy of her voice. Returns how
   * many were new, because "0 added" and "48 added" are different answers to
   * the same click and she should not have to guess which happened.
   */
  importStyleExamples(pairs: readonly { quote: string | null; body: string }[]): number {
    const teacherId = this.supabase.teacherId;
    if (!teacherId) return 0;

    const courseId = this._course()?.id ?? null;
    const seen = new Set(this._styleExamples().map((e) => e.id));
    const now = new Date().toISOString();
    const written: TeacherStyleExample[] = [];

    for (const pair of pairs) {
      const teacherText = pair.body.trim();
      if (!teacherText) continue;

      const studentText = pair.quote?.trim() || null;
      const id = derivedId('style-example', `${studentText ?? ''}\u00bb${teacherText}`);
      if (seen.has(id)) continue;
      seen.add(id);

      written.push({
        id,
        teacher_id: teacherId,
        course_id: courseId,
        source: 'past_feedback',
        student_text: studentText,
        teacher_text: teacherText,
        tags: [],
        active: true,
        created_at: now,
        updated_at: now,
      });
    }

    if (!written.length) return 0;

    this._styleExamples.update((list) => [...list, ...written]);
    for (const row of written) this.persist(() => this.repository.saveStyleExample(row));
    return written.length;
  }

  /**
   * A student on the roster.
   *
   * The roster is what work is attributed to — by the Drive account she
   * confirms, or failing that by the file name — so it has to be possible to
   * put a real girl on it. It used to exist only because the app shipped with
   * a fictional class already in it.
   */
  addStudent(fullName: string, email?: string, courseIds: readonly UUID[] = []): Student | null {
    const teacherId = this.supabase.teacherId;
    const name = fullName.trim();
    if (!teacherId || !name) return null;

    const now = new Date().toISOString();
    const student: Student = {
      id: newId(),
      teacher_id: teacherId,
      full_name: name,
      email: email?.trim() || null,
      class_name: null,
      drive_account_email: null,
      drive_folder_id: null,
      notes: null,
      active: true,
      created_at: now,
      updated_at: now,
    };

    this._students.update((list) => [...list, student]);
    this.persist(() => this.repository.saveStudent(student));
    // After the student, so each enrollment row's foreign key resolves —
    // `persist` sends writes in the order they were made.
    this.enrollStudent(student.id, courseIds);
    return student;
  }

  /**
   * Puts a student in courses — one row each, however many she is in.
   *
   * Ids that are not one of her courses are skipped rather than written: the
   * database would refuse them anyway (RLS checks both ends), and a refusal
   * surfaces as a save error she can do nothing about. A course she is
   * already in is skipped too, so the table's unique pair holds. Returns the
   * courses she was newly enrolled in.
   */
  enrollStudent(studentId: UUID, courseIds: readonly UUID[]): Course[] {
    if (!this._students().some((s) => s.id === studentId)) return [];

    const known = new Map(this._courses().map((c) => [c.id, c]));
    const already = new Set(
      this._courseStudents()
        .filter((l) => l.student_id === studentId)
        .map((l) => l.course_id),
    );

    const added: Course[] = [];
    const now = new Date().toISOString();
    for (const courseId of new Set(courseIds)) {
      const course = known.get(courseId);
      if (!course || already.has(courseId)) continue;

      const link: CourseStudent = {
        id: newId(),
        course_id: courseId,
        student_id: studentId,
        created_at: now,
      };
      this._courseStudents.update((list) => [...list, link]);
      this.persist(() => this.repository.saveCourseStudent(link));
      added.push(course);
    }
    return added;
  }

  /** Takes a student out of one course. She stays on the roster. */
  unenrollStudent(studentId: UUID, courseId: UUID): boolean {
    const link = this._courseStudents().find(
      (l) => l.student_id === studentId && l.course_id === courseId,
    );
    if (!link) return false;

    this._courseStudents.update((list) => list.filter((l) => l.id !== link.id));
    this.persist(() => this.repository.deleteCourseStudents([link.id]));
    return true;
  }

  /** The courses a student is in, in the order the course list shows them. */
  coursesOf(studentId: UUID): Course[] {
    const ids = new Set(
      this._courseStudents()
        .filter((l) => l.student_id === studentId)
        .map((l) => l.course_id),
    );
    return this.courses().filter((c) => ids.has(c.id));
  }

  /**
   * Drops everything loaded and returns to empty.
   *
   * Called on sign-out. Without it the next person to sign in on this machine
   * would see the previous teacher's submissions until hydration finished
   * replacing them — and would see hers permanently for any record the new
   * account has none of.
   */
  reset(): void {
    this._courses.set([]);
    this._selectedCourseId.set(null);
    this._assignments.set([]);
    this._selectedYear.set(null);
    this._submissions.set([]);
    this._rounds.set([]);
    this._students.set([]);
    this._courseStudents.set([]);
    this._courseRules.set([]);
    this._courseMaterials.set([]);
    this._gradingCategories.set([]);
    this._stageCriteria.set([]);
    this.categoryHistory = [];
    this._gradingEntries.set([]);
    this._criterionScores.set([]);
    this._studentForms.set([]);
    this._studentEmails.set([]);
    this._reliabilityChecks.set([]);
    this._annotations.set([]);
    this._feedbackLogs.set([]);
    this._messageTemplates.set([]);
    this._conversations.set([]);
    this._styleExamples.set([]);
    this.folders.set({});
    this._sync.set(IDLE);
    this._hydrated.set(false);
    this._loadedHers.set(false);
    this._persistError.set(null);
    this.failedWrites = [];
  }

  studentName(studentId: UUID): string {
    return this._students().find((s) => s.id === studentId)?.full_name ?? '—';
  }

  submission(id: UUID | null | undefined): Submission | undefined {
    if (!id) return undefined;
    return this._submissions().find((s) => s.id === id);
  }

  submissionByDriveFile(fileId: string): Submission | undefined {
    return this._submissions().find((s) => s.drive_file_id === fileId);
  }

  /**
   * The one submission a student can have on an assignment.
   *
   * `submissions` is unique on `(assignment_id, student_id)` — that constraint
   * is the domain rule, not an implementation detail, and anything that writes
   * a submission has to resolve against it. The sync used to look a file up by
   * `drive_file_id` alone, so a student who already had a row with no file on
   * it got a second insert that Postgres refused outright.
   */
  submissionFor(assignmentId: UUID, studentId: UUID): Submission | undefined {
    return this._submissions().find(
      (s) => s.assignment_id === assignmentId && s.student_id === studentId,
    );
  }

  /** A specific round, for writers that must not mint a rival to an existing one. */
  round(submissionId: UUID, roundNumber: number): SubmissionRound | undefined {
    return this._rounds().find(
      (r) => r.submission_id === submissionId && r.round_number === roundNumber,
    );
  }

  /** True when anything is anchored to this round — so its text must not move. */
  roundIsAnnotated(roundId: UUID): boolean {
    return this._annotations().some((a) => a.round_id === roundId);
  }

  annotation(id: UUID): Annotation | undefined {
    return this._annotations().find((a) => a.id === id);
  }

  roundFor(submissionId: UUID): SubmissionRound | undefined {
    return this._rounds()
      .filter((r) => r.submission_id === submissionId)
      .sort((a, b) => b.round_number - a.round_number)[0];
  }

  /**
   * Comments still waiting for a decision on the round she would open.
   *
   * The round rather than the submission, so the dashboard and the list agree
   * with the review screen. Counting every round's leftovers promised her work
   * that opening the submission would not show.
   */
  annotationsPending(submissionId: UUID): number {
    const roundId = this.roundFor(submissionId)?.id;
    if (!roundId) return 0;
    return this._annotations().filter((a) => a.round_id === roundId && a.status === 'pending')
      .length;
  }

  // -- annotation review ----------------------------------------------------

  setAnnotationStatus(id: UUID, status: AnnotationStatus) {
    const before = this.annotation(id);
    // Re-asserting the status she already chose is not a second decision.
    if (!before || before.status === status) return;

    this.remember(before);

    this.writeAnnotation(id, (a) => ({
      ...a,
      status,
      resolved_in_round:
        status === 'resolved' ? (this.roundFor(a.submission_id)?.round_number ?? 1) : null,
      updated_at: new Date().toISOString(),
    }));

    // `resolved` is about the student's next draft, not about the wording, so
    // it teaches nothing and is deliberately not logged.
    if (status === 'accepted') this.logDecision(before, 'accepted', before.body, null);
    if (status === 'dismissed') this.logDecision(before, 'dismissed', null, null);

    this.rebuildGradingForm(before.submission_id);
  }

  /** The teacher rewrote a comment: her wording wins, the AI's is kept. */
  editAnnotation(id: UUID, body: string) {
    const before = this.annotation(id);
    const text = body.trim();

    if (before) this.remember(before);

    this.writeAnnotation(id, (a) => ({
      ...a,
      body: text,
      status: 'edited' as AnnotationStatus,
      edited_by_teacher: true,
      updated_at: new Date().toISOString(),
    }));

    if (!before) return;

    // Opening the editor and saving it untouched is an acceptance. Logging it
    // as a rewrite would teach the model that its own wording was a correction
    // of itself.
    const action: LearningAction = text === before.ai_body ? 'accepted' : 'edited';
    this.logDecision(
      before,
      action,
      text,
      action === 'edited' ? describeEdit(before.ai_body ?? '', text) : null,
    );

    this.rebuildGradingForm(before.submission_id);
  }

  // -- taking a decision back -----------------------------------------------

  /**
   * What each comment looked like immediately before her last decision on it.
   *
   * In memory only, and deliberately. This is for the click she regrets a
   * second after making it, not a permanent history — persisting it would mean
   * a table, a policy and a migration to serve a case the fallback below
   * already handles honestly.
   */
  private readonly previous = new Map<UUID, Annotation>();

  private remember(annotation: Annotation) {
    this.previous.set(annotation.id, annotation);
  }

  /**
   * Every comment can be taken back, including after a reload.
   *
   * A button that is there sometimes and not others — with the difference
   * being whether the page happened to reload since — is worse than no button:
   * she would learn it is unreliable rather than learn the rule.
   *
   * Except a note she wrote herself and has done nothing to since: it is
   * accepted from birth, and "undoing" that left it exactly as it was.
   */
  canUndo(id: UUID): boolean {
    const annotation = this.annotation(id);
    if (!annotation || annotation.status === 'pending') return false;
    return !(
      annotation.origin === 'teacher' &&
      annotation.status === 'accepted' &&
      !this.previous.has(id)
    );
  }

  /**
   * Puts a comment back the way it was before her last decision.
   *
   * Exact when the previous state is still in memory. After a reload it falls
   * back to the comment's resting state — undrafted for the model's comments,
   * accepted for the ones she wrote herself, since a comment of hers was never
   * pending and returning it to "awaiting a decision" would invent a step that
   * never happened.
   *
   * The learning log entry goes with it. The log is keyed on the comment and
   * read as the record of what she wanted, so a decision she reversed must
   * leave nothing behind — otherwise an edit she took back still teaches the
   * model a phrasing she rejected, silently and a year later.
   */
  undoDecision(id: UUID) {
    const current = this.annotation(id);
    if (!current || current.status === 'pending') return;

    const prior = this.previous.get(id);

    this.writeAnnotation(id, (a) => ({
      ...a,
      ...(prior
        ? {
            status: prior.status,
            body: prior.body,
            edited_by_teacher: prior.edited_by_teacher,
            resolved_in_round: prior.resolved_in_round,
          }
        : {
            status: (a.origin === 'teacher' ? 'accepted' : 'pending') as AnnotationStatus,
            // Back to the model's wording, which is what "before she touched
            // it" means for a drafted comment. Her own comments have no draft
            // behind them, so their text stands.
            body: a.origin === 'teacher' ? a.body : (a.ai_body ?? a.body),
            edited_by_teacher: a.origin === 'teacher',
            resolved_in_round: null,
          }),
      updated_at: new Date().toISOString(),
    }));

    this.forgetDecision(id);
    this.previous.delete(id);
    this.rebuildGradingForm(current.submission_id);
  }

  /** Drops the learning-log entry for one comment, if it left one. */
  private forgetDecision(id: UUID) {
    const logged = this._feedbackLogs().find(
      (l) => l.target_type === 'annotation' && l.target_id === id,
    );
    if (!logged) return;

    this._feedbackLogs.update((list) => list.filter((l) => l.id !== logged.id));
    this.persist(() => this.repository.deleteFeedbackLogs([logged.id]));
  }

  /**
   * A paper put in by hand, with no Drive and no shared folder.
   *
   * "חלון להכנסת עבודה כקובץ באופן מידי ללא שיתוף ממייל או דרייב." Everything
   * until now arrived through the sync, which needs the girl to have shared a
   * folder and the teacher to have connected Drive — a chain with several
   * places to be waiting on somebody else. Sometimes she simply has the file.
   *
   * The submission carries no Drive linkage at all, and that is recorded
   * rather than faked: `drive_file_id` stays null, so nothing later tries to
   * post comments back to a document that was never in a folder, and the
   * screens can say where this one came from.
   */
  addUploadedSubmission(input: {
    studentId: UUID;
    title: string | null;
    blocks: DocumentBlock[];
    text: string;
    fileName: string;
    /** Which task it is for. Without one, the course's first. */
    assignmentId?: UUID;
  }): Submission | null {
    const assignment =
      (input.assignmentId && this.assignmentById(input.assignmentId)) || this._assignment();
    if (!assignment || !input.blocks.length) return null;
    // One paper per student per task is a rule of the database, so asking for a
    // second is refused here, rather than looking saved and failing behind her.
    if (
      this._submissions().some(
        (p) => p.assignment_id === assignment.id && p.student_id === input.studentId,
      )
    ) {
      return null;
    }

    const now = new Date().toISOString();
    const submission: Submission = {
      id: newId(),
      assignment_id: assignment.id,
      student_id: input.studentId,
      status: 'new',
      current_round: 1,
      title: input.title?.trim() || null,
      drive_file_id: null,
      // Kept, because it is the only trace of where this came from and she
      // will want to know which file she uploaded when two look alike.
      drive_file_name: input.fileName,
      drive_mime_type: null,
      drive_web_view_link: null,
      drive_owner_email: null,
      drive_creator_email: null,
      drive_created_at: null,
      drive_modified_at: null,
      drive_revision_count: null,
      drive_metadata_raw: null,
      last_synced_at: null,
      word_count: input.text.trim().split(/\s+/).filter(Boolean).length,
      presentation_score: null,
      ongoing_score: null,
      created_at: now,
      updated_at: now,
    };

    this.addSubmission(submission);
    this.addRound({
      id: newId(),
      submission_id: submission.id,
      round_number: 1,
      document_text: input.text,
      document_blocks: input.blocks,
      drive_revision_id: null,
      received_at: now,
      scoring: null,
      // Nothing has been sent and nothing drafted: this paper has just walked
      // in. Stated rather than left undefined, so the review screen reads it
      // as a fresh round rather than as a record it half-understands.
      notes_sent_at: null,
      ai_summary: null,
      ai_summary_confirmed_at: null,
      created_at: now,
      updated_at: now,
    });

    return submission;
  }

  // -- removing things ------------------------------------------------------
  //
  // Asked for across the board: "אופצייה למחיקת שם תלמידה", "אופצייה למחיקת
  // שורה כשהוא לוקח מידע מהדרייב", "בכלל מחיקה בכל חלון". Every list in the
  // app could be added to and none could be corrected, so a girl who left the
  // course, a duplicate row from a re-sync, or a paper synced from the wrong
  // folder stayed on screen for the rest of the year.

  /**
   * Removes a student and everything of hers.
   *
   * Her papers, their rounds, their comments and their scores go too. Postgres
   * cascades them; the local mirror does the same by hand, because a delete
   * that leaves the paper behind puts a submission on screen belonging to
   * nobody — and the roster is what every screen resolves a name through.
   *
   * Nothing in Drive is touched. Her folder and the student's own document are
   * hers, and this removes what Margin holds, not what the girl wrote.
   */
  deleteStudent(id: UUID) {
    if (!this._students().some((s) => s.id === id)) return;

    const orphaned = new Set(
      this._submissions()
        .filter((s) => s.student_id === id)
        .map((s) => s.id),
    );

    this._students.update((list) => list.filter((s) => s.id !== id));
    // The database cascades these; the local copy has to be told.
    this._courseStudents.update((list) => list.filter((l) => l.student_id !== id));
    this._submissions.update((list) => list.filter((s) => s.student_id !== id));
    this._rounds.update((list) => list.filter((r) => !orphaned.has(r.submission_id)));
    this._annotations.update((list) => list.filter((a) => !orphaned.has(a.submission_id)));
    this._gradingEntries.update((list) => list.filter((e) => !orphaned.has(e.submission_id)));
    this._criterionScores.update((list) => list.filter((c) => !orphaned.has(c.submission_id)));
    this._studentEmails.update((list) => list.filter((e) => !orphaned.has(e.submission_id)));

    this.persist(() => this.repository.deleteStudents([id]));
  }

  /**
   * Removes one paper — a row synced from the wrong folder, a duplicate, a
   * draft she does not want marked.
   *
   * The student stays. Deleting a paper is not deleting the girl, and the two
   * being one button is how a roster loses someone by accident.
   */
  deleteSubmission(id: UUID) {
    if (!this._submissions().some((s) => s.id === id)) return;

    this._submissions.update((list) => list.filter((s) => s.id !== id));
    this._rounds.update((list) => list.filter((r) => r.submission_id !== id));
    this._annotations.update((list) => list.filter((a) => a.submission_id !== id));
    this._gradingEntries.update((list) => list.filter((e) => e.submission_id !== id));
    this._criterionScores.update((list) => list.filter((c) => c.submission_id !== id));
    this._studentEmails.update((list) => list.filter((e) => e.submission_id !== id));

    this.persist(() => this.repository.deleteSubmissions([id]));
  }

  /**
   * Removes a paper that is not hers, and keeps it removed.
   *
   * The file stays in the student's Drive, so deleting alone lasted until the
   * next sync brought it back. Its id is kept with the student, and the sync
   * passes over it until the teacher takes it back.
   */
  removePaper(id: UUID) {
    const paper = this._submissions().find((s) => s.id === id);
    if (!paper) return;
    if (paper.drive_file_id) {
      const file = { id: paper.drive_file_id, name: paper.drive_file_name ?? paper.title ?? '' };
      this.writeIgnoredFiles(paper.student_id, (list) => [
        ...list.filter((f) => f.id !== file.id),
        file,
      ]);
    }
    this.deleteSubmission(id);
  }

  /** The student went on in the copy with the notes; the sync stops reading the old file. */
  markFileReplaced(studentId: UUID, file: { id: string; name: string }) {
    this.writeIgnoredFiles(studentId, (list) => [
      ...list.filter((f) => f.id !== file.id),
      { ...file, replaced: true },
    ]);
  }

  /** Lets the sync take a removed file again. Its old notes are gone. */
  takeFileBack(studentId: UUID, fileId: string) {
    this.writeIgnoredFiles(studentId, (list) => list.filter((f) => f.id !== fileId));
  }

  private writeIgnoredFiles(studentId: UUID, change: (list: IgnoredFile[]) => IgnoredFile[]) {
    const student = this._students().find((s) => s.id === studentId);
    if (!student) return;
    const written: Student = {
      ...student,
      ignored_files: change(student.ignored_files ?? []),
      updated_at: new Date().toISOString(),
    };
    this._students.update((list) => list.map((s) => (s.id === studentId ? written : s)));
    this.persist(() => this.repository.saveStudent(written));
  }

  /**
   * Points a student at her own Drive folder.
   *
   * Accepts either a folder id or the address she copied out of the browser —
   * nobody has a folder id to hand, and a field that silently rejects the URL
   * she pasted is a field she will conclude is broken.
   *
   * Returns false when she typed something that is not a folder at all, and
   * leaves what was there alone. The alternative — storing null — would wipe a
   * working folder the moment she pasted the wrong thing, and tell her nothing;
   * clearing the field is how she clears the folder, and that still works.
   */
  setStudentFolder(studentId: UUID, idOrUrl: string): boolean {
    const folder = folderIdFrom(idOrUrl);
    if (folder === null && idOrUrl.trim()) return false;

    let written: Student | undefined;
    this._students.update((list) =>
      list.map((s) => {
        if (s.id !== studentId || s.drive_folder_id === folder) return s;
        written = { ...s, drive_folder_id: folder, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveStudent(written!));
    return true;
  }

  /**
   * A student list, written to the roster and into the current course.
   *
   * Fills in what is blank and leaves what is there, except the conflicts she
   * chose to replace. Returns how many were new and how many already existed.
   */
  applyRoster(plan: RosterPlan, replace: ReadonlySet<string>): { added: number; existing: number } {
    const course = this._course()?.id;
    const courseIds = course ? [course] : [];
    const now = new Date().toISOString();
    let added = 0;

    for (const row of plan.added) {
      const student = this.addStudent(row.name, row.email ?? undefined, courseIds);
      if (!student) continue;
      added += 1;
      this.writeStudent({
        ...student,
        phone: row.phone,
        mobile: row.mobile,
        class_name: row.class_name,
        roster_details: row.details,
        updated_at: now,
      });
    }

    for (const { student, row } of plan.existing) {
      const chosen = (field: ContactField) =>
        replace.has(`${student.id}:${field}`) ? row[field] : (student[field] ?? row[field]);
      this.writeStudent({
        ...student,
        email: chosen('email') ?? null,
        phone: chosen('phone') ?? null,
        mobile: chosen('mobile') ?? null,
        class_name: student.class_name ?? row.class_name,
        roster_details: row.details,
        updated_at: now,
      });
      this.enrollStudent(student.id, courseIds);
    }

    return { added, existing: plan.existing.length };
  }

  private writeStudent(student: Student) {
    this._students.update((list) => list.map((s) => (s.id === student.id ? student : s)));
    this.persist(() => this.repository.saveStudent(student));
  }

  /**
   * Who this name or address already belongs to.
   *
   * "המזהה יהיה כפול לא רק המייל אלא גם השם" — a roster keyed on the address
   * alone lets the same girl in twice under two mail accounts, and one keyed
   * on the name alone refuses two genuinely different girls called נועה. So
   * both are checked, and what comes back is the row that clashed rather than
   * a boolean: the screen has to be able to say *which* student it means
   * before asking whether to replace her or add another.
   *
   * Names are compared with the geresh normalised, because ברקוביץ׳ and
   * ברקוביץ' are the same surname typed on two keyboards.
   */
  findStudentClash(
    fullName: string,
    email?: string | null,
  ): { student: Student; on: 'name' | 'email' } | null {
    const name = normaliseName(fullName);
    const address = email?.trim().toLowerCase() || null;

    for (const student of this._students()) {
      /**
       * Both address fields, because they are filled at different moments.
       *
       * `email` is what she types when adding a girl to the roster;
       * `drive_account_email` is the account confirmed later against a shared
       * folder. Checking only the second let a duplicate typed at the point of
       * adding straight through — which is the exact moment this is supposed
       * to catch one.
       */
      const known = [student.drive_account_email, student.email]
        .filter(Boolean)
        .map((value) => value!.toLowerCase());

      if (address && known.includes(address)) return { student, on: 'email' };
    }

    for (const student of this._students()) {
      if (name && normaliseName(student.full_name) === name) return { student, on: 'name' };
    }

    return null;
  }

  /** The year-end form for one student, generated and then hers to edit. */
  saveStudentForm(form: StudentGradingForm) {
    this._studentForms.update((list) => [...list.filter((f) => f.id !== form.id), form]);
    this.persist(() => this.repository.saveStudentForm(form));
  }

  // -- the message to the student -------------------------------------------

  /** The drafted message for a submission, if one has been written. */
  /**
   * The message for the round she is on.
   *
   * By round and not by paper: once the first round's message was sent, a
   * corrected version needs a message of its own, and finding the old one
   * first meant the second could never be written.
   */
  studentEmail(submissionId: UUID): StudentEmail | undefined {
    const roundId = this.roundFor(submissionId)?.id ?? null;
    const all = this._studentEmails().filter((e) => e.submission_id === submissionId);
    return all.find((e) => e.round_id === roundId) ?? all.find((e) => e.round_id === null);
  }

  /** A freshly drafted message, replacing any earlier draft for the round. */
  saveStudentEmail(email: StudentEmail) {
    this.writeEmail(email);
  }

  /**
   * She picked one of the options.
   *
   * The chosen text becomes both the working copy and `ai_body` — the baseline
   * every later edit is measured against. Picking is not itself a decision
   * worth logging: what she does to the text afterwards is.
   */
  chooseEmailVariant(emailId: UUID, key: string) {
    const email = this._studentEmails().find((e) => e.id === emailId);
    const variant = email?.variants.find((v) => v.key === key);
    if (!email || !variant || email.selected_variant_key === key) return;

    this.writeEmail({
      ...email,
      selected_variant_key: key,
      subject: variant.subject,
      body: variant.body,
      ai_body: variant.body,
      edited_by_teacher: false,
      updated_at: new Date().toISOString(),
    });
  }

  /**
   * Her rewrite of the drafted message.
   *
   * Logged as it happens rather than at the point of sending, so the pair
   * survives even if she never sends this one — and superseded in place, so a
   * dozen small saves stay one record of where the message ended up.
   */
  editStudentEmail(emailId: UUID, patch: { subject?: string; body?: string }) {
    const email = this._studentEmails().find((e) => e.id === emailId);
    if (!email) return;

    const subject = patch.subject?.trim() ?? email.subject;
    const body = patch.body?.trim() ?? email.body;
    if (subject === email.subject && body === email.body) return;

    const next: StudentEmail = {
      ...email,
      subject,
      body,
      edited_by_teacher: body !== email.ai_body,
      updated_at: new Date().toISOString(),
    };
    this.writeEmail(next);
    this.logEmailDecision(next);
  }

  /**
   * She confirmed the message went out.
   *
   * Confirmed, not assumed: Margin hands the message to her own mail client and
   * has no way of knowing what happened next. Marking it sent because a button
   * was pressed would be the same fiction the review screen used to tell.
   */
  markStudentEmailSent(emailId: UUID) {
    const email = this._studentEmails().find((e) => e.id === emailId);
    if (!email || email.status === 'sent') return;

    const now = new Date().toISOString();
    const next: StudentEmail = {
      ...email,
      status: 'sent',
      sent_at: now,
      error_message: null,
      updated_at: now,
    };
    this.writeEmail(next);
    // Supersedes the edit log with the text she actually stood behind.
    this.logEmailDecision(next);
    this.setSubmissionStatus(email.submission_id, 'notes_sent');
  }

  /**
   * She has decided this round needs no message.
   *
   * Recorded rather than left blank, because "no message" and "not written
   * yet" look identical on an empty screen and mean opposite things — one is
   * finished, the other is waiting for her.
   *
   * Nothing is logged to the learning loop. There is no drafted text she
   * accepted or rejected here, and a decision about whether to write at all
   * teaches nothing about how she writes.
   *
   * The submission moves on. Her notes reached the student on the document
   * itself; the message was only ever the covering note.
   */
  skipStudentEmail(submissionId: UUID) {
    const submission = this.submission(submissionId);
    if (!submission) return;

    const now = new Date().toISOString();
    const existing = this.studentEmail(submissionId);

    if (existing?.status === 'sent') return; // Already gone. Nothing to skip.

    const next: StudentEmail = existing
      ? { ...existing, status: 'skipped', error_message: null, updated_at: now }
      : {
          id: derivedId(
            'student-email',
            `${submissionId}:${this.roundFor(submissionId)?.id ?? 'no-round'}`,
          ),
          submission_id: submissionId,
          student_id: submission.student_id,
          round_id: this.roundFor(submissionId)?.id ?? null,
          subject: '',
          body: '',
          variants: [],
          selected_variant_key: null,
          ai_body: null,
          edited_by_teacher: false,
          status: 'skipped',
          sent_at: null,
          error_message: null,
          created_at: now,
          updated_at: now,
        };

    this.writeEmail(next);
    this.setSubmissionStatus(submissionId, 'notes_sent');
  }

  /**
   * A message she wrote herself and sent from her own mail.
   *
   * Kept with no drafted text behind it, which is what marks it as hers: her
   * writing is what every later draft is modelled on, and a whole message in
   * her own words is the clearest sample of how she writes to a student. Until
   * this existed, writing from her own template taught the model nothing.
   *
   * `body` is her text as she wrote it, before the student's name, the list of
   * stages and the link are filled in, so nothing about one student travels
   * with it into another student's draft.
   */
  recordOwnEmail(submissionId: UUID, subject: string, body: string) {
    const submission = this.submission(submissionId);
    const text = body.trim();
    if (!submission || !text) return;

    const now = new Date().toISOString();
    const roundId = this.roundFor(submissionId)?.id ?? null;
    const existing = this.studentEmail(submissionId);

    this.writeEmail({
      id:
        existing?.id ??
        derivedId('student-email', `${submissionId}:${roundId ?? 'no-round'}`),
      submission_id: submissionId,
      student_id: submission.student_id,
      round_id: roundId,
      subject: subject.trim(),
      body: text,
      variants: [],
      selected_variant_key: null,
      ai_body: null,
      edited_by_teacher: false,
      status: 'sent',
      sent_at: now,
      error_message: null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    this.setSubmissionStatus(submissionId, 'notes_sent');
  }

  /** She changed her mind and does want to write one after all. */
  unskipStudentEmail(submissionId: UUID) {
    const existing = this.studentEmail(submissionId);
    if (existing?.status !== 'skipped') return;

    this.writeEmail({ ...existing, status: 'draft', updated_at: new Date().toISOString() });
    this.setSubmissionStatus(submissionId, 'in_review');
  }

  /** The authenticity observations for one round, replaced when re-run. */
  saveReliabilityCheck(check: ReliabilityCheck) {
    this._reliabilityChecks.update((list) => [...list.filter((c) => c.id !== check.id), check]);
    this.persist(() => this.repository.saveReliabilityCheck(check));
  }

  reliabilityCheck(submissionId: UUID, roundId: UUID | null): ReliabilityCheck | undefined {
    return this._reliabilityChecks().find(
      (c) => c.submission_id === submissionId && c.round_id === roundId,
    );
  }

  /**
   * Accounts seen on submissions for students whose account is not yet known.
   *
   * The bridge between the two matching signals. A file matched by name still
   * carries the address it was submitted from, and once the teacher confirms
   * that address belongs to that girl, every later file from her is matched on
   * the account instead — which cannot be typed wrong.
   *
   * Deliberately a suggestion rather than an inference: the app has just
   * guessed at this student from a filename, and promoting that guess into a
   * permanent identity without asking would make one bad match permanent.
   */
  observedAccounts(): { student: Student; email: string; submissionId: UUID }[] {
    // Nothing to confirm against demonstration records: the write would be
    // refused, and offering it invites her to hit an RLS error for a row that
    // was never hers.
    if (!this._loadedHers()) return [];

    const seen = new Map<UUID, { student: Student; email: string; submissionId: UUID }>();

    for (const submission of this._submissions()) {
      const email = submission.drive_owner_email?.trim();
      if (!email) continue;

      const student = this._students().find((s) => s.id === submission.student_id);
      // Nothing to confirm once she has an account on file.
      if (!student || student.drive_account_email) continue;
      if (seen.has(student.id)) continue;

      seen.set(student.id, { student, email, submissionId: submission.id });
    }

    return [...seen.values()];
  }

  /**
   * The teacher confirms an address belongs to a student.
   *
   * Refuses a student who is not hers. `students_owner` compares `teacher_id`
   * to `auth.uid()`, and a seeded student carries the demonstration teacher's
   * id — so writing one is refused every time, and the refusal reads as a
   * permissions problem rather than as "these are not your records".
   */
  setStudentDriveAccount(studentId: UUID, email: string) {
    const teacherId = this.supabase.teacherId;
    const student = this._students().find((s) => s.id === studentId);
    if (!student || (teacherId && student.teacher_id !== teacherId)) return;

    const address = email.trim().toLowerCase() || null;
    let written: Student | undefined;

    this._students.update((list) =>
      list.map((s) => {
        if (s.id !== studentId || s.drive_account_email === address) return s;
        written = { ...s, drive_account_email: address, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveStudent(written!));
  }

  /** Her address for the student, filled in when the roster had none. */
  setStudentEmailAddress(studentId: UUID, address: string) {
    const email = address.trim() || null;
    let written: Student | undefined;
    this._students.update((list) =>
      list.map((s) => {
        if (s.id !== studentId || s.email === email) return s;
        written = { ...s, email, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveStudent(written!));
  }

  private writeEmail(email: StudentEmail) {
    this._studentEmails.update((list) => [...list.filter((e) => e.id !== email.id), email]);
    this.persist(() => this.repository.saveStudentEmail(email));
  }

  /**
   * What she made of the drafted message.
   *
   * The same record the annotation loop writes, with the same one-per-target
   * rule — so the email path teaches the model through exactly the channel the
   * comments already do, and the next draft is conditioned on both.
   */
  private logEmailDecision(email: StudentEmail) {
    if (!email.ai_body) return;

    const edited = email.body.trim() !== email.ai_body.trim();
    const label = email.variants.find((v) => v.key === email.selected_variant_key)?.label;

    this.logLearning({
      targetType: 'student_email',
      targetId: email.id,
      action: edited ? 'edited' : 'accepted',
      aiText: email.ai_body,
      finalText: email.body,
      changeNote: edited ? describeEdit(email.ai_body, email.body) : null,
      // Which register she asked for. For a message there is no student
      // sentence to quote, and the option she started from is what makes the
      // pair readable a year later.
      contextExcerpt: label ? `ניסוח: ${label}` : null,
    });
  }

  /**
   * Rebuilds one submission's grading form from its comments.
   *
   * Recomputed rather than appended to, so the form follows her decisions in
   * both directions: a comment she dismisses after resolving it leaves the
   * form, and one she reinstates comes back. Lines she wrote herself are not
   * derived from anything and are carried through untouched.
   */
  private rebuildGradingForm(submissionId: UUID) {
    const categories = this._gradingCategories();
    if (!categories.length) return;

    // Each comment is categorised against the round it was written on. Using
    // the current round for all of them put every earlier-round comment into
    // the fallback heading, on a form that still looked complete.
    const blocksFor = (roundId: UUID) =>
      this._rounds().find((r) => r.id === roundId)?.document_blocks ?? [];
    // Lines she typed onto the form herself. A line that came from a note of
    // her own is rebuilt from that note like any other; carried through as
    // well, it was added again on every rebuild and stayed after the note went.
    const mine = this._gradingEntries().filter(
      (e) => e.submission_id === submissionId && e.origin === 'teacher' && !e.annotation_id,
    );

    const next = buildEntries(submissionId, this._annotations(), blocksFor, categories, mine);
    const nextIds = new Set(next.map((e) => e.id));

    const removed = this._gradingEntries()
      .filter((e) => e.submission_id === submissionId && !nextIds.has(e.id))
      .map((e) => e.id);

    this._gradingEntries.update((list) => [
      ...list.filter((e) => e.submission_id !== submissionId),
      ...next,
    ]);

    if (removed.length) this.persist(() => this.repository.deleteGradingEntries(removed));
    for (const entry of next) this.persist(() => this.repository.saveGradingEntry(entry));
  }

  /**
   * Records what she decided about a drafted comment.
   *
   * One log per comment: changing her mind supersedes the previous entry
   * rather than appending, so the log stays a record of where each comment
   * ended up. A trail of superseded decisions would teach the model phrasings
   * she has since moved away from.
   */
  private logDecision(
    annotation: Annotation,
    action: LearningAction,
    finalText: string | null,
    changeNote: string | null,
  ) {
    // Only a drafted comment carries a signal. There is nothing to compare a
    // comment she wrote herself against.
    if (annotation.origin !== 'ai' || !annotation.ai_body) return;

    this.logLearning({
      targetType: 'annotation',
      targetId: annotation.id,
      action,
      aiText: annotation.ai_body,
      finalText,
      changeNote,
      // The student's own words, so the pair stays interpretable a year later
      // and the model can see what kind of text drew which response.
      contextExcerpt: annotation.anchor.quote,
    });
  }

  /**
   * Writes one decision, whatever it was about.
   *
   * Every kind of drafted text goes through here, and the supersede rule is
   * the reason it is one function rather than one per screen: keyed on
   * (`target_type`, `target_id`), so a second thought about the same comment —
   * or the same message — replaces the first instead of stacking beside it.
   * Two implementations of that rule would drift, and the drift would only
   * show up a year later as a model learning phrasings she had abandoned.
   */
  private logLearning(input: {
    targetType: LearningTargetType;
    targetId: UUID;
    action: LearningAction;
    aiText: string;
    finalText: string | null;
    changeNote: string | null;
    contextExcerpt: string | null;
  }) {
    /**
     * Nothing to attribute the decision to, so it is not recorded.
     *
     * `learning_feedback_log` carries her id and her course, and both are
     * checked by RLS. A log minted with a placeholder for either would be
     * refused by Postgres — and because writes are fire-and-forget, it would
     * look on screen exactly like a decision that had been remembered.
     */
    const teacherId = this.supabase.teacherId;
    const course = this._course();
    if (!teacherId || !course) return;

    const existing = this._feedbackLogs().find(
      (l) => l.target_type === input.targetType && l.target_id === input.targetId,
    );

    const log: LearningFeedbackLog = {
      id: existing?.id ?? newId(),
      teacher_id: teacherId,
      course_id: course.id,
      target_type: input.targetType,
      target_id: input.targetId,
      action: input.action,
      ai_text: input.aiText,
      final_text: input.finalText,
      change_note: input.changeNote,
      context_excerpt: input.contextExcerpt,
      created_at: new Date().toISOString(),
    };

    this._feedbackLogs.update((list) => [...list.filter((l) => l.id !== log.id), log]);
    this.persist(() => this.repository.saveFeedbackLog(log));
  }

  setSubmissionStatus(id: UUID, status: SubmissionStatus) {
    this.updateSubmission(id, { status });
  }

  /**
   * Records that a comment reached the student's document.
   *
   * Written the instant Drive confirms it, before anything else can fail. If
   * the database write behind this one fails, the retry re-saves the record it
   * already holds rather than posting a second comment — which is why the
   * signal is updated first and the id comes from Drive rather than from us.
   */
  markAnnotationPosted(id: UUID, commentId: string) {
    const now = new Date().toISOString();
    this.writeAnnotation(id, (a) => ({
      ...a,
      posted_comment_id: commentId,
      posted_at: now,
      updated_at: now,
    }));
  }

  /**
   * Records the marker number placed in the document for a comment.
   *
   * Written the moment Drive accepts the insertion. Non-null is what makes a
   * re-send leave that glyph alone: the alternative is a second number beside
   * the same sentence, or the same sentence renumbered between rounds.
   */
  markAnnotationNumbered(id: UUID, markerNumber: number) {
    this.writeAnnotation(id, (a) => ({
      ...a,
      marker_number: markerNumber,
      updated_at: new Date().toISOString(),
    }));
  }

  /** Forgets a marker, once it has been taken out of the document. */
  clearAnnotationMarker(id: UUID) {
    this.writeAnnotation(id, (a) => ({
      ...a,
      marker_number: null,
      updated_at: new Date().toISOString(),
    }));
  }

  /**
   * Runs an outward action with the same failure handling as a database write.
   *
   * Posting a comment to Drive is a write like any other from the teacher's
   * side — she pressed a button and expects it to have happened — so it earns
   * the same banner and the same working "try again" rather than a private
   * error on one screen. The queued thunk must be safe to run twice; the
   * comment poster's is, because it re-checks `posted_comment_id` first.
   */
  queueWrite(work: () => Promise<void>) {
    this.persist(work);
  }

  // -- Drive configuration --------------------------------------------------

  setDriveFolder(ownerId: UUID, folderId: string | null) {
    this.folders.update((map) => {
      const next = { ...map };
      if (folderId) next[ownerId] = folderId;
      else delete next[ownerId];
      return next;
    });
    this.persist(() => this.repository.saveDriveFolder(ownerId, folderId));
  }

  // -- writes from the sync -------------------------------------------------

  setSyncState(patch: Partial<SyncState>) {
    this._sync.update((state) => ({ ...state, ...patch }));
  }

  /** Inserts a submission the sync has just discovered in the folder. */
  addSubmission(submission: Submission) {
    this._submissions.update((list) => [...list, submission]);
    this.persist(() => this.repository.saveSubmission(submission));
  }

  /**
   * Moves a paper to another task, when it was filed under the wrong one.
   *
   * Only before it is checked: notes and scores belong to the task's own
   * rubric and would not mean the same thing under another. And never onto a
   * task she already has a paper for. Returns whether it moved.
   */
  moveSubmission(id: UUID, assignmentId: UUID): boolean {
    const paper = this._submissions().find((s) => s.id === id);
    if (!paper || paper.assignment_id === assignmentId) return false;
    if (!this.assignmentById(assignmentId)) return false;
    if (this.submissionFor(assignmentId, paper.student_id)) return false;
    if (this._annotations().some((a) => a.submission_id === id)) return false;
    if (this._criterionScores().some((c) => c.submission_id === id)) return false;

    this.updateSubmission(id, { assignment_id: assignmentId });
    return true;
  }

  /** Applies whatever the sync learned about an existing submission. */
  updateSubmission(id: UUID, patch: Partial<Submission>) {
    let written: Submission | undefined;
    this._submissions.update((list) =>
      list.map((s) => {
        if (s.id !== id) return s;
        written = { ...s, ...patch, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveSubmission(written!));
  }

  /**
   * Swaps out a round's *drafted, undecided* comments.
   *
   * Deliberately narrow. It used to clear the round outright, which meant a
   * second pass destroyed every decision she had already made on the first —
   * accepted, rewritten and dismissed alike — with no warning and nothing to
   * undo. What a regeneration may replace is only what she has not yet looked
   * at: comments the model drafted that are still `pending`.
   *
   * Anything she wrote herself, and anything she has decided, survives. So an
   * empty list is no longer a way to wipe the round; it removes the untouched
   * drafts and leaves her work standing.
   *
   * One consequence, deliberately left alone: a new pass can draft a comment
   * on words she has already decided about, and both will be listed. Dropping
   * the overlap would mean silently discarding model output, which is a
   * judgement about her review rather than a mechanical de-duplication.
   */
  replaceDraftedAnnotations(roundId: UUID, annotations: readonly Annotation[]) {
    const isUntouchedDraft = (a: Annotation) =>
      a.round_id === roundId && a.origin === 'ai' && a.status === 'pending';

    const removed = this._annotations()
      .filter(isUntouchedDraft)
      .map((a) => a.id);

    this._annotations.update((list) => [
      ...list.filter((a) => !isUntouchedDraft(a)),
      ...annotations,
    ]);

    if (removed.length) this.persist(() => this.repository.deleteAnnotations(removed));
    for (const annotation of annotations) {
      this.persist(() => this.repository.saveAnnotation(annotation));
    }
  }

  /**
   * Adds a round, or replaces the one already holding that id.
   *
   * Appending blindly would put two rows for the same round in the signal when
   * the sync resolves an existing round rather than minting a rival id — the
   * database upserts on the primary key and would have been right while the
   * screen showed a duplicate.
   */
  addRound(round: SubmissionRound) {
    this._rounds.update((list) => [...list.filter((r) => r.id !== round.id), round]);
    this.persist(() => this.repository.saveRound(round));
  }

  /**
   * Replaces a round's captured text.
   *
   * Only ever called for a round whose notes have not been sent — once the
   * teacher has sent comments, a further edit by the student opens a *new*
   * round instead, so nothing she has already annotated is overwritten.
   */
  replaceRoundDocument(roundId: UUID, patch: Partial<SubmissionRound>) {
    let written: SubmissionRound | undefined;
    this._rounds.update((list) =>
      list.map((r) => {
        if (r.id !== roundId) return r;
        written = { ...r, ...patch, updated_at: new Date().toISOString() };
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveRound(written!));
  }

  /** Waits for outstanding writes — used by tests, not by the UI. */
  async settled(): Promise<void> {
    /**
     * Drained in rounds, because a write can start another one.
     *
     * Posting a comment to Drive is queued like any other write, and when it
     * comes back it records the comment id — a second write, added to the
     * queue while the first is still running. A single `allSettled` snapshots
     * the array as it was and returns without ever seeing it.
     *
     * That hole was invisible while writes were issued eagerly: the nested one
     * started in the same microtask and had finished long before anyone
     * looked. Ordering the queue moved it behind everything ahead of it, and
     * `settled()` began returning while the id was still unwritten — which is
     * "the reload forgot what it had already sent", and worse, a
     * `retryFailedWrites` that reports success early.
     */
    while (this.pending.length) {
      const batch = this.pending;
      this.pending = [];
      await Promise.allSettled(batch);
    }
  }

  // -- failed writes --------------------------------------------------------

  /**
   * Re-runs everything that failed to save.
   *
   * The point of holding the failed writes rather than only their error: a
   * banner she can only dismiss tells her the work is lost, which is a worse
   * outcome than the one this exists to prevent. Reconnecting and pressing
   * "try again" has to actually save the afternoon's review.
   */
  async retryFailedWrites(): Promise<boolean> {
    const queued = this.failedWrites;
    this.failedWrites = [];
    this._persistError.set(null);

    for (const write of queued) this.persist(write);
    await this.settled();

    return this._persistError() === null;
  }

  /** She has read it. A further failure raises it again. */
  dismissPersistError() {
    this._persistError.set(null);
  }

  /** How many changes are sitting unsaved. */
  readonly unsavedCount = () => this.failedWrites.length;

  // -- plumbing -------------------------------------------------------------

  private pending: Promise<unknown>[] = [];
  /** The last write issued. The next one waits on it. Never rejects. */
  private tail: Promise<unknown> = Promise.resolve();
  private failedWrites: (() => Promise<void>)[] = [];

  private writeAnnotation(id: UUID, apply: (a: Annotation) => Annotation) {
    let written: Annotation | undefined;
    this._annotations.update((list) =>
      list.map((a) => {
        if (a.id !== id) return a;
        written = apply(a);
        return written;
      }),
    );
    if (written) this.persist(() => this.repository.saveAnnotation(written!));
  }

  /**
   * Fire-and-forget, but **in order**.
   *
   * The screen never waits on the network — that has not changed. What has is
   * that each write leaves only after the one before it has come back, and
   * that ordering is load-bearing rather than tidiness.
   *
   * Every caller here adds a parent before its children: the sync writes the
   * submission and then its first round, the review writes the round and then
   * its comments. Issued concurrently, those two requests race, and Postgres
   * decides the winner. When the child wins, its RLS policy — `owns_submission`
   * and its siblings are `exists` clauses — finds no parent and refuses the
   * insert as a *permissions* violation:
   *
   *   new row violates row-level security policy for table "submission_rounds"
   *
   * which sends anyone reading it to check grants, roles and policies for a
   * bug that is none of those things.
   *
   * The race was always here and was hidden by the demonstration data: the
   * seed's submissions were written at startup, awaited in foreign-key order,
   * so a sync nearly always *adopted* a row that already existed and never
   * took the path that inserts a submission and its round together. An empty
   * account takes that path for every paper that arrives.
   *
   * A failed write does not break the chain — the catch is inside it — so one
   * refusal cannot strand every later save behind it.
   */
  private persist(write: () => Promise<void>) {
    const promise = this.tail.then(write).catch((error: unknown) => {
      // Kept, not dropped: this is the change she just made on screen, and it
      // exists nowhere else once this promise settles.
      this.failedWrites.push(write);
      this.noteFailure('save', error);
    });

    this.tail = promise;
    this.pending.push(promise);
  }

  private noteFailure(kind: PersistFailure['kind'], error: unknown) {
    const detail = errorText(error);

    this._persistError.update((current) => {
      const details = current?.details ?? [];
      return {
        // A failed load is the graver of the two and keeps the wording.
        kind: current?.kind === 'load' ? 'load' : kind,
        count: (current?.count ?? 0) + 1,
        signedOut: current?.signedOut || detail.includes(NOT_SIGNED_IN),
        // Distinct, and capped: three tables failing the same way is the
        // useful signal, a hundred repeats of one is noise.
        details: details.includes(detail) ? details : [...details, detail].slice(-4),
      };
    });
  }
}

/** Later records win by id; unknown ones are appended. */
function mergeById<T extends { id: string }>(base: T[], overrides: T[]): T[] {
  if (overrides.length === 0) return base;
  const byId = new Map(base.map((item) => [item.id, item]));
  for (const item of overrides) byId.set(item.id, item);
  return [...byId.values()];
}

/**
 * What the banner shows for one failed write.
 *
 * Some errors already know how to say themselves to a teacher — a Drive
 * refusal can tell a permission she never granted apart from a folder she
 * cannot see, and that wording exists precisely because the raw one is a wall
 * of Google JSON. Lead with it and keep the raw line after, so the banner is
 * readable without becoming less useful to whoever debugs it.
 *
 * Duck-typed rather than imported: the store has no business depending on the
 * Drive layer, and anything that carries teacher-facing wording qualifies.
 */
/** How long to wait out a token the validator thinks is from the future. */
const TOKEN_SKEW_RETRY_MS = 1500;

/**
 * A token rejected for being fractionally too new.
 *
 * Matched on the wording because there is no code for it: PostgREST answers
 * with a message and nothing else. Deliberately narrow — an expired token, a
 * malformed one and a missing one are all genuinely wrong and must not be
 * retried into looking fine.
 */
function isTokenTooNew(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /issued at future|iat.*future/i.test(text);
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const hebrew = (error as { hebrew?: unknown }).hebrew;
  return typeof hebrew === 'string' && hebrew.trim()
    ? `${hebrew} — ${error.message}`
    : error.message;
}

/** A rubric line is worth a whole number of points, from 0 to 100. */
function clampPoints(points: number): number {
  return Number.isFinite(points) ? Math.min(100, Math.max(0, Math.round(points))) : 0;
}
