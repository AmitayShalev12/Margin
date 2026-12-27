import { WordCopy } from '../../core/export/word-copy';
import { NotesToDrive } from '../../shared/ui/notes-to-drive/notes-to-drive';
import { PaperChatPanel } from './paper-chat-panel';
import { runChecks } from '../../core/checks/checks';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterEveryRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink } from '@angular/router';

import { AnnotationGenerator } from '../../core/ai/annotation-generator';
import { DataStore } from '../../core/data/data-store';
import {
  Annotation,
  AnnotationKind,
  AnnotationStatus,
  DocumentBlock,
  TextAnchor,
  UUID,
} from '../../core/models';
import {
  ANNOTATION_STATE_LABEL,
  KIND_LABEL,
  LEGEND_KINDS,
  kindClass,
} from '../../core/presentation/annotation-kind';
import { renderBlock, sectionsOf } from '../../core/presentation/document-render';
import { savedComments } from '../../core/presentation/saved-comments';
import { OwnNoteMemory } from '../../core/learning/own-note-memory';
import { ruleKindFor, toldRule } from '../../core/learning/told';
import { RememberNote } from '../../shared/ui/remember-note/remember-note';
import { roundChanges } from '../../core/rounds/round-changes';
import { SELECTION_REFUSAL, anchorFromSelection } from '../../core/presentation/selection-anchor';
import { submittedAt } from '../../core/presentation/submission-status';
import { Viewport } from '../../core/viewport';
import { BidiText } from '../../shared/ui/bidi-text/bidi-text';
import { Working } from '../../shared/ui/working/working';
import { ReliabilityPanel } from '../../shared/ui/reliability-panel/reliability-panel';

import { CountPipe } from '../../core/presentation/count';
import { FEATURE_FLAGS } from '../../core/features';
/** A run of text as the template needs it, with its styling already decided. */
interface ViewRun {
  text: string;
  ltr: boolean;
  annotationId: UUID | null;
  kindClass: string;
  stateClass: string;
}

interface ViewBlock {
  id: string;
  isHeading: boolean;
  isTitle: boolean;
  text: string;
  runs: ViewRun[];
  /** New or rewritten since the version before this one. */
  isChanged: boolean;
}

interface ViewComment {
  id: UUID;
  kindLabel: string;
  kindClass: string;
  stateLabel: string;
  quote: string;
  body: string;
  short: string;
  isPending: boolean;
  isResolved: boolean;
  /** Whether her decision on this one can still be taken back. */
  canUndo: boolean;
  /** She wrote it herself, so it is hers to change or remove, not to decide on. */
  isOwn: boolean;
  /**
   * Already sent to the student's Drive.
   *
   * Undo restores what Margin holds; it cannot reach into her Drive and unsay
   * something. Said on the button rather than left to be discovered, because
   * the discovery would be a student having read a comment she withdrew.
   */
  wasPosted: boolean;
}

interface ViewSection {
  id: string;
  title: string;
  open: boolean;
  countText: string;
  comments: ViewComment[];
}

/** "12 הערות" — with the Hebrew singular and dual handled. */
function commentCount(n: number): string {
  if (n === 1) return 'הערה אחת';
  if (n === 2) return 'שתי הערות';
  return `${n} הערות`;
}

/**
 * The review screen: the submitted document with the teacher's comments
 * anchored inline, the way she would read them in a margin.
 *
 * Desktop puts the comments in a column beside the document; mobile has no
 * room for that, so tapping a highlight opens the comment in a bottom sheet
 * and the same comments are also listed under the document, grouped by
 * section and collapsed.
 */
@Component({
  selector: 'app-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CountPipe, NgTemplateOutlet, RouterLink, BidiText, NotesToDrive, PaperChatPanel, ReliabilityPanel, RememberNote, Working],
  templateUrl: './review.html',
  styleUrl: './review.scss',
})
export class Review {
  private readonly data = inject(DataStore);
  private readonly router = inject(Router);
  protected readonly viewport = inject(Viewport);
  protected readonly generator = inject(AnnotationGenerator);

  readonly submissionId = input<string>('');

  protected readonly legend = LEGEND_KINDS.map((kind) => ({
    // Carried, not just rendered: the same list is the kind picker for a
    // comment she writes herself, and that needs the value behind the label.
    kind,
    label: KIND_LABEL[kind],
    class: kindClass(kind),
  }));

  private readonly openSections = signal<Record<string, boolean>>({});
  protected readonly sheetId = signal<UUID | null>(null);
  protected readonly editingId = signal<UUID | null>(null);
  protected readonly draft = signal('');

  protected readonly submission = computed(
    () => this.data.submission(this.submissionId()) ?? this.data.courseSubmissions()[0],
  );

  protected readonly student = computed(() => this.data.studentName(this.submission().student_id));

  protected readonly flags = computed(() => {
    const paper = this.submission();
    const round = paper && this.data.roundFor(paper.id);
    const task = paper && this.data.assignmentById(paper.assignment_id);
    if (!paper || !round) return [];
    const hers = this.data.submissions().filter((s) => s.student_id === paper.student_id);
    const courseTasks = task ? this.data.assignmentsOf(task.course_id) : [];
    const earlier = this.data
      .rounds()
      .filter((r) => r.id !== round.id && hers.some((p) => p.id === r.submission_id));
    const flags = runChecks({
      paper,
      round,
      earlierRounds: earlier,
      annotations: this.data.annotations(),
      tasks: courseTasks,
      handedIn: new Set(hers.map((s) => s.assignment_id)),
    });
    // The list of earlier notes says the same thing, note by note.
    return this.changes() ? flags.filter((f) => !f.id.startsWith('same-sentence:')) : flags;
  });

  // -- the papers on either side of this one ---------------------------------

  /** Every paper handed in for the same task, in the order of the class list. */
  private readonly siblings = computed(() => {
    const paper = this.submission();
    if (!paper) return [];
    return this.data
      .submissions()
      .filter((p) => p.assignment_id === paper.assignment_id)
      .sort((a, b) =>
        this.data.studentName(a.student_id).localeCompare(this.data.studentName(b.student_id), 'he'),
      );
  });

  /** "2 מתוך 5", and the papers before and after. Null when this is the only one. */
  protected readonly place = computed(() => {
    const all = this.siblings();
    const at = all.findIndex((p) => p.id === this.submission()?.id);
    if (at < 0 || all.length < 2) return null;
    return {
      text: `עבודה ${at + 1} מתוך ${all.length}`,
      previous: all[at - 1]?.id ?? null,
      next: all[at + 1]?.id ?? null,
    };
  });

  // -- what the corrected version changed -------------------------------------

  /** Against the round before this one. Null on a first round. */
  protected readonly changes = computed(() => {
    const paper = this.submission();
    const round = paper && this.data.roundFor(paper.id);
    if (!paper || !round || round.round_number < 2) return null;
    const result = roundChanges(
      this.data.round(paper.id, round.round_number - 1),
      round,
      this.data.annotations(),
    );
    if (!result) return null;
    return {
      ...result,
      notes: result.notes.map((n) => ({
        ...n,
        kindLabel: KIND_LABEL[n.kind],
        kindClass: kindClass(n.kind),
      })),
      title: !result.notes.length
        ? 'גרסה מתוקנת: מה השתנה'
        : `מהסבב הקודם: ${result.handled} מתוך ${result.notes.length} המשפטים שהערת עליהם שונו. לחיצה לפירוט`,
    };
  });

  /** First name only — the send button reads better as "לנועה" than in full. */
  protected readonly firstName = computed(() => this.student().split(' ')[0]);

  /**
   * A comment to jump to, from a screen that lists notes away from the paper.
   *
   * Bound from `?comment=` by the router's component input binding. The grading
   * form and the email screen both show her own comments stripped of the
   * sentence that provoked them; getting back to the paper meant finding it by
   * eye, which for a seventeen-criterion form over forty comments is not a
   * thing anyone does twice.
   */
  readonly comment = input<string>();
  /** Where the link came from, when it says: 'mail' for the message screen. */
  readonly from = input<string>();

  /** Briefly marked after a jump, so the eye lands on the right sentence. */
  protected readonly found = signal<string | null>(null);

  /**
   * Jumps once the comment actually exists on screen.
   *
   * The annotations arrive with the round rather than with the route, so
   * acting on the parameter the moment it appears would scroll to a paragraph
   * that has not been rendered yet.
   */
  /** Each paper opens at the top, not wherever the last one was scrolled to. */
  private readonly toTop = effect(() => {
    this.submissionId();
    // Everything half-done on the last paper stays with it. The box for a note
    // of her own mattered most: it kept the last paper's sentence, and saving
    // it wrote a note onto this one, anchored to words that are not here.
    this.removed.set(null);
    this.approvingRest.set(false);
    this.composing.set(null);
    this.picking.set(false);
    this.copyOpen.set(false);
    this.activeId.set(null);
    this.ownBody.set('');
    this.selectionError.set(null);
    this.cameFrom.set(null);
    this.editingId.set(null);
    this.tellingId.set(null);
    this.toldSaved.set(false);
    this.justAdded.set(null);
    this.sheetId.set(null);
    queueMicrotask(() => {
      window.scrollTo({ top: 0 });
      document.getElementById('main')?.scrollTo({ top: 0 });
    });
  });

  /**
   * The note the address asked for, once it has been jumped to.
   *
   * A plain field and not the highlight: the highlight clears itself after a
   * few seconds, and guarding on it made the page jump back to the sentence
   * every time it did, for as long as she stayed.
   */
  private jumped: string | null = null;

  private readonly jump = effect(() => {
    const id = this.comment();
    if (!id || this.jumped === id) return;
    if (!this.live().some((a) => a.id === id)) return;

    this.jumped = id;
    this.reveal(id);
  });

  /**
   * The course this paper belongs to becomes the course that is open.
   *
   * A paper opened from the waiting list on the home screen can belong to a
   * course other than the one she was last in. The rules, the materials and
   * her style examples all come from the open course, so that paper was
   * checked by another course's rules, and what she said to the AI about a
   * note was filed under it.
   */
  private readonly ownCourse = effect(() => {
    const paper = this.data.submission(this.submissionId());
    const course = paper && this.data.assignmentById(paper.assignment_id)?.course_id;
    if (course && this.data.course()?.id !== course) untracked(() => this.data.selectCourse(course));
  });

  /** What the drafting run said about this paper, and no other. */
  protected readonly gen = computed(() => this.generator.stateFor(this.submission().id));

  protected readonly roundNumber = computed(() => this.submission().current_round);

  protected readonly context = computed(() => {
    // This paper's own task and course, not whichever one was last opened:
    // with sixteen stages the two are usually different.
    const task = this.data.assignmentById(this.submission().assignment_id);
    const course = this.data.courses().find((c) => c.id === task?.course_id);
    const where = [course?.name ?? this.data.course()?.name, task?.title]
      .filter(Boolean)
      .join(', ');
    return where ? `סבב ${this.roundNumber()} · ${where}` : `סבב ${this.roundNumber()}`;
  });

  /**
   * When this round arrived, to the minute.
   *
   * Shown for every round including the first: a paper handed in at 23:58 on
   * the night of a deadline and one handed in at 09:10 the next morning are
   * both "אתמול", and the difference is exactly what she is looking for.
   */
  protected readonly submittedAt = computed(() => submittedAt(this.round()?.received_at));

  protected readonly round = computed(() => this.data.roundFor(this.submission().id));

  /**
   * Comments on the round being read, that the teacher hasn't thrown away.
   *
   * Scoped to the round, not the submission. Everything else on this screen
   * already is — the document, the sections, the margin — and the mismatch had
   * a specific consequence: on a submission whose earlier round carried
   * comments, `hasComments()` was true while the list rendered nothing, because
   * those comments anchor to block ids belonging to the previous document. The
   * screen then showed the paper with no comments *and* no "draft me some",
   * because that button only appears when there are none. Every count on the
   * screen was describing a round the teacher wasn't looking at.
   */
  private readonly live = computed(() => {
    const roundId = this.round()?.id;
    if (!roundId) return [];
    return this.data
      .annotations()
      .filter((a) => a.round_id === roundId && a.status !== 'dismissed');
  });

  private readonly blocks = computed<readonly DocumentBlock[]>(
    () => this.round()?.document_blocks ?? [],
  );

  protected readonly hasComments = computed(() => this.live().length > 0);

  protected readonly hasDocument = computed(() => this.blocks().length > 0);

  /**
   * The drafted batch's restatement, shown once before she works through the
   * comments. Confirming it is what makes the batch hers.
   */
  protected readonly pendingSummary = computed(() => {
    const round = this.round();
    if (!round?.ai_summary || round.ai_summary_confirmed_at) return null;
    return round.ai_summary;
  });

  /** Counts per category, so the restatement can be checked against the batch. */
  protected readonly batchBreakdown = computed(() =>
    LEGEND_KINDS.map((kind) => ({
      label: KIND_LABEL[kind],
      class: kindClass(kind),
      count: this.live().filter((a) => a.kind === kind).length,
    })).filter((entry) => entry.count > 0),
  );

  protected readonly viewBlocks = computed<ViewBlock[]>(() => {
    const annotations = this.live();
    const changed = this.changes()?.changedBlockIds;
    return this.blocks().map((block) => ({
      id: block.id,
      isHeading: block.type === 'heading',
      isTitle: block.type === 'heading' && (block.level ?? 1) === 1,
      text: block.text,
      isChanged: changed?.has(block.id) ?? false,
      runs:
        block.type === 'heading'
          ? []
          : renderBlock(block, annotations).map((run) => {
              const annotation = run.annotation_id
                ? annotations.find((a) => a.id === run.annotation_id)
                : undefined;
              return {
                text: run.text,
                ltr: run.ltr,
                annotationId: run.annotation_id,
                kindClass: annotation ? kindClass(annotation.kind) : '',
                stateClass: annotation ? this.stateClass(annotation) : '',
              };
            }),
    }));
  });

  /**
   * Comments grouped by the document's own sections. A seminar paper can
   * carry forty of these; arriving as one flat list would be unreadable.
   */
  protected readonly sections = computed<ViewSection[]>(() => {
    const open = this.openSections();
    // Until she starts on the drafted batch only her own notes show: a note
    // she has just written has to be there, whatever else is waiting.
    const annotations = this.pendingSummary()
      ? this.live().filter((a) => a.origin === 'teacher')
      : this.live();
    const blocks = this.blocks();

    const all = sectionsOf(blocks);
    // The first section that has a note in it. The paper's opening section
    // often has none, and then every group arrived closed and the notes she
    // was told about were nowhere to be seen.
    const firstId = all.find((section) =>
      section.block_indexes.some((i) => annotations.some((a) => a.anchor.block_id === blocks[i]?.id)),
    )?.id;

    return all
      .map((section) => {
        const blockIds = new Set(
          section.block_indexes.map((i) => blocks[i]?.id).filter((id): id is string => !!id),
        );
        const comments = annotations
          .filter((a) => blockIds.has(a.anchor.block_id))
          .sort(
            (a, b) =>
              a.anchor.block_index - b.anchor.block_index || a.anchor.start - b.anchor.start,
          );
        const pending = comments.filter((c) => c.status === 'pending').length;

        return {
          id: section.id,
          title: section.title,
          // The first section is open by default; the rest wait to be asked.
          open: open[section.id] ?? section.id === firstId,
          countText:
            pending === 0
              ? 'הכול הוחלט'
              : pending === 1
                ? 'הערה אחת מחכה לך'
                : `${pending} הערות מחכות לך`,
          comments: comments.map((c) => this.toView(c)),
        };
      })
      .filter((section) => section.comments.length > 0);
  });

  protected readonly counterText = computed(() => {
    const total = this.live().length;
    const resolved = this.live().filter((a) => a.status === 'resolved').length;
    return `${commentCount(total)} · ${resolved === 1 ? 'אחת טופלה' : `${resolved} טופלו`}`;
  });

  protected readonly pendingCount = computed(
    () => this.live().filter((a) => a.status === 'pending').length,
  );

  protected readonly sendHint = computed(() => {
    const n = this.pendingCount();
    if (n === 0) return this.live().length ? 'כל ההערות מוכנות' : '';
    if (n === 1) return 'הערה אחת עדיין מחכה להחלטה';
    return `${n} הערות עדיין מחכות להחלטה`;
  });

  protected readonly sheetComment = computed(() => {
    const id = this.sheetId();
    if (!id) return null;
    const annotation = this.live().find((a) => a.id === id);
    return annotation ? this.toView(annotation) : null;
  });

  /**
   * Opens the section, scrolls the sentence into view, and marks it.
   *
   * Deliberately the sentence in the paper rather than the comment card: the
   * question behind "take me to the comment" is *where in the work is this*,
   * and the card on its own answers the half she already had.
   *
   * Waits a frame because the section is opened in the same tick and the
   * paragraph is not in the DOM until the template has rendered it.
   */
  /**
   * From a comment to the sentence it is about.
   *
   * The other direction already existed — tapping a highlight in the paper
   * finds its comment. Going back was left to the eye, which on a paper long
   * enough to need forty comments is a scroll each time.
   */
  protected reveal(annotationId: string) {
    this.tapRun(annotationId);
    this.found.set(annotationId);
    // Kept past the highlight's four seconds: the way back has to outlast the
    // glow, or it disappears exactly when she looks up and wants it.
    this.cameFrom.set(annotationId);

    requestAnimationFrame(() => {
      /**
       * The highlighted run, or the paragraph it sits in.
       *
       * A comment anchored to a heading has no run — headings are rendered
       * without them — so the run alone would leave that button doing nothing
       * at all, which is indistinguishable from broken.
       */
      const anchor = this.live().find((a) => a.id === annotationId)?.anchor;
      const target =
        document.querySelector(`[data-annotation="${annotationId}"]`) ??
        (anchor ? document.querySelector(`[data-block="${anchor.block_id}"]`) : null);

      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });

    // Long enough to find it, short enough not to become part of the page.
    setTimeout(() => {
      if (this.found() === annotationId) this.found.set(null);
    }, 4000);
  }

  // -- the way back ---------------------------------------------------------
  //
  // "לקח אותי למקום בעבודה, אז צריך להיות גם כפתור חזור, תחזיר אותי, חזרה
  // להערה... כי אז אחרת אני חצי מהזמן גוללת."
  //
  // Jumping to the place in the paper was only half a journey. On a paper long
  // enough to need forty comments, finding the comment again is a scroll every
  // single time — which is the same complaint that produced the jump button in
  // the first place, in the other direction.

  /** The comment she jumped from, until she goes back or jumps again. */
  protected readonly cameFrom = signal<string | null>(null);

  /**
   * True when she arrived here from the grading form.
   *
   * `comment` is the query parameter that link carries, so its presence is the
   * record of where she came from — and going back to a form she never opened
   * would be a button that guesses.
   */
  protected readonly fromGradingForm = computed(() => !!this.comment() && this.from() !== 'mail');

  /** Back to the comment card, wherever the page has scrolled to since. */
  protected backToComment() {
    const id = this.cameFrom();
    if (!id) return;

    this.found.set(id);
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-comment="${id}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });

    setTimeout(() => {
      if (this.found() === id) this.found.set(null);
    }, 4000);
  }

  protected dismissBack() {
    this.cameFrom.set(null);
  }

  // -- a comment of her own --------------------------------------------------
  //
  // Everything else on this screen began as a draft: the model proposed and
  // she accepted, edited or threw it away. A teacher reading a paper notices
  // things the model did not, and waiting for a draft that will never come —
  // or editing an unrelated comment into the one she meant — is not a thing
  // she should have to do.

  /** The span she selected and is writing about, once it anchors. */
  protected readonly composing = signal<TextAnchor | null>(null);
  protected readonly ownBody = signal('');
  protected readonly ownKind = signal<AnnotationKind>('language');
  protected readonly selectionError = signal<string | null>(null);
  // -- notes beside their sentence (desktop) ---------------------------------

  /** Every note, in reading order, for the margin beside the paper. */
  protected readonly marginComments = computed(() => this.sections().flatMap((s) => s.comments));

  /** The note she is on: shown whole, and lined up exactly with its sentence. */
  protected readonly activeId = signal<string | null>(null);

  /** Where each note sits in the margin, which ones ended up far from their sentence, and how tall it all is. */
  protected readonly placed = signal<{
    tops: ReadonlyMap<string, number>;
    far: ReadonlySet<string>;
    /** Notes above the open one that had no room beside the paper; folded into one line. */
    above: ReadonlySet<string>;
    height: number;
  }>({
    tops: new Map(),
    far: new Set(),
    above: new Set(),
    height: 0,
  });

  /** Folds the open note shut, so every note is back in its place. */
  protected showAll() {
    this.activeId.set(null);
  }

  private readonly aligned = viewChild<ElementRef<HTMLElement>>('aligned');

  protected isOpenCard(id: string): boolean {
    return this.activeId() === id || this.editingId() === id || this.tellingId() === id;
  }

  protected activate(id: string) {
    if (this.activeId() !== id) this.activeId.set(id);
  }

  private readonly heights = new Map<string, number>();

  /**
   * A folded note is not on the page and measures as nothing. Taken at that,
   * it always fitted, came back, no longer fitted and was folded again, without
   * end. It keeps the height it had when it was last seen, open or closed.
   */
  private heightOf(id: string, card: HTMLElement | null): number {
    const key = `${id} ${this.isOpenCard(id)}`;
    if (card?.offsetHeight) this.heights.set(key, card.offsetHeight);
    return this.heights.get(key) ?? 90;
  }

  /**
   * Puts each note level with its sentence.
   *
   * A note goes where its sentence is; when the note above reaches lower, it
   * goes just under that one. The note she is on is placed exactly, and the
   * ones above it make room upward, so the open one is always beside its words.
   * Measured from the page itself, so it follows fonts, the window's width and
   * notes opening and closing.
   */
  private layoutMargin() {
    const box = this.aligned()?.nativeElement;
    if (!box) return;
    const base = box.getBoundingClientRect().top;
    const gap = 8;
    const anchors = new Map(this.live().map((a) => [a.id, a.anchor.block_id]));

    const items = this.marginComments().map((c) => {
      const sentence =
        document.querySelector(`[data-annotation="${c.id}"]`) ??
        document.querySelector(`[data-block="${anchors.get(c.id) ?? ''}"]`);
      const card = box.querySelector<HTMLElement>(`[data-comment="${c.id}"]`);
      return {
        id: c.id,
        target: sentence ? Math.max(0, sentence.getBoundingClientRect().top - base) : 0,
        height: this.heightOf(c.id, card),
      };
    });
    items.sort((a, b) => a.target - b.target);

    const tops = new Map<string, number>();
    const pinned = items.findIndex((i) => i.id === this.activeId());
    const from = pinned < 0 ? 0 : pinned;
    // Downward from the pinned note (or the first).
    let floor = 0;
    for (let i = from; i < items.length; i++) {
      const top = i === from ? items[i].target : Math.max(items[i].target, floor);
      tops.set(items[i].id, top);
      floor = top + items[i].height + gap;
    }
    /**
     * Upward from it, each note ending above the one below. The open note
     * never moves off its sentence: the notes that would rise past the top
     * of the margin fold into one line there instead.
     */
    const above = new Set<string>();
    const fold = 40;
    let ceiling = tops.get(items[from]?.id ?? '') ?? 0;
    for (let i = from - 1; i >= 0; i--) {
      const top = Math.min(items[i].target, ceiling - gap - items[i].height);
      if (top < fold && (above.size || top < 0)) {
        above.add(items[i].id);
        continue;
      }
      tops.set(items[i].id, top);
      ceiling = top;
    }
    // Once any are folded, the line saying so needs its room at the top.
    if (above.size) {
      for (const [id, top] of [...tops]) {
        if (top < fold && id !== items[from]?.id) {
          above.add(id);
          tops.delete(id);
        }
      }
    }

    const far = new Set(
      items
        .filter((i) => tops.has(i.id) && Math.abs((tops.get(i.id) ?? 0) - i.target) > 80)
        .map((i) => i.id),
    );
    const height = Math.max(0, ...items.filter((i) => tops.has(i.id)).map((i) => (tops.get(i.id) ?? 0) + i.height));

    const before = untracked(this.placed);
    const same =
      before.height === height &&
      before.tops.size === tops.size &&
      [...tops].every(([id, top]) => Math.abs((before.tops.get(id) ?? -1) - top) < 0.5) &&
      before.far.size === far.size &&
      [...far].every((id) => before.far.has(id)) &&
      before.above.size === above.size &&
      [...above].every((id) => before.above.has(id));
    if (!same) this.placed.set({ tops, far, above, height });
  }

  private readonly measure = afterEveryRender(() => this.layoutMargin());

  /** The paper changes height without a render: fonts arriving, the window narrowing. */
  private readonly watchSizes = (() => {
    if (typeof ResizeObserver === 'undefined') return null;
    const observer = new ResizeObserver(() => this.layoutMargin());
    inject(DestroyRef).onDestroy(() => observer.disconnect());
    effect(() => {
      const box = this.aligned()?.nativeElement;
      observer.disconnect();
      if (!box) return;
      observer.observe(box);
      const paper = box.closest('.layout')?.querySelector('.document');
      if (paper) observer.observe(paper);
    });
    return observer;
  })();

  /** The conversation with the AI about this paper, beside it. */
  protected readonly chatOpen = signal(false);

  /** Saving a copy with the notes to the student's Drive folder. */
  protected readonly copyOpen = signal(false);
  private readonly word = inject(WordCopy);
  protected readonly canCopy = computed(() => this.word.canCopy(this.submission().id));

  /** She pressed "add a note" and the paper waits for her to mark a sentence. */
  protected readonly picking = signal(false);

  /**
   * The button's way in. A sentence already marked opens the note at once;
   * otherwise the paper waits for one, and says so.
   */
  protected startOwnComment() {
    this.selectionError.set(null);
    if (window.getSelection()?.toString().trim()) {
      this.captureSelection();
      if (this.composing()) return;
    }
    this.picking.set(true);
  }

  /** Notes she wrote before, to use again with one press. */
  protected readonly saved = computed(() =>
    this.composing() ? savedComments(this.data.annotations(), this.ownBody(), this.ownKind()) : [],
  );

  /**
   * Reads what she selected in the paper.
   *
   * The offsets come from searching the block's own text rather than from the
   * DOM: the rendered paragraph is a row of spans with template whitespace
   * between them, and counting characters through it puts every anchor a few
   * positions out — invisibly, and only for some paragraphs.
   */
  protected captureSelection() {
    const selection = window.getSelection();
    const raw = selection?.toString() ?? '';

    // A click with no drag is her reading, not writing. It clears nothing and
    // complains about nothing.
    if (!raw.trim() || !selection?.rangeCount) return;

    const node = selection.anchorNode;
    const element = node instanceof Element ? node : node?.parentElement;
    const block = element?.closest('[data-block]') ?? null;
    const blockId = block?.getAttribute('data-block') ?? null;

    /**
     * Only the part inside the paragraph she started in. A drag that slips
     * into the next one was refused, and the refusal was out of sight.
     */
    let text = raw;
    let before: string | undefined;
    if (block) {
      const inside = selection.getRangeAt(0).cloneRange();
      if (!block.contains(inside.startContainer)) inside.setStart(block, 0);
      if (!block.contains(inside.endContainer)) inside.setEnd(block, block.childNodes.length);
      text = inside.toString();
      const lead = document.createRange();
      lead.setStart(block, 0);
      lead.setEnd(inside.startContainer, inside.startOffset);
      before = lead.toString();
    }

    const result = anchorFromSelection(this.blocks(), blockId, text, before);

    if (!result.ok) {
      this.composing.set(null);
      // `empty` and `no_block` are her clicking about the page; only a real
      // refusal earns a line of red.
      this.selectionError.set(
        result.reason === 'empty' || result.reason === 'no_block'
          ? null
          : SELECTION_REFUSAL[result.reason],
      );
      return;
    }

    this.selectionError.set(null);
    this.picking.set(false);
    this.composing.set(result.anchor);
    this.ownBody.set('');
    this.ownFor.set('student');
    this.ownError.set(null);
  }

  /**
   * A drag that began in the paper, wherever the mouse is let go. In Hebrew a
   * line ends at the margin, so the hand often stops outside the paper, and
   * listening on the paper alone lost the selection without a word.
   */
  protected startSelecting() {
    this.selectionError.set(null);
    document.addEventListener('mouseup', () => this.captureSelection(), { once: true });
  }

  // Who a note of her own is for: the student, the AI's next checks, or both.
  protected readonly ownForOptions = [
    { key: 'student', label: 'לתלמידה' },
    { key: 'both', label: 'לתלמידה, ושה־AI יזכור לבדיקות הבאות' },
    { key: 'ai', label: 'רק ל־AI, התלמידה לא תראה' },
  ] as const;
  protected readonly ownFor = signal<'student' | 'both' | 'ai'>('student');
  protected readonly ownError = signal<string | null>(null);

  /** Keeps her note as a rule of the course. False, with the reason shown, when it cannot be. */
  private rememberOwn(): boolean {
    const said = this.ownBody().trim();
    if (!said) {
      this.ownError.set('צריך לכתוב את ההערה.');
      return false;
    }
    // A rule goes out with other students' papers.
    const result = this.memory.remember(this.submission().id, this.ownKind(), said);
    if (result === 'personal') {
      this.ownError.set(
        'ה־AI לא יכול לזכור את זה ככה, כי יש כאן שם של תלמידה או משפט מהעבודה שלה. אפשר לנסח באופן כללי.',
      );
      return false;
    }
    return result === 'saved';
  }

  private readonly memory = inject(OwnNoteMemory);
  /** The notes on this paper she wrote herself. */
  protected readonly own = computed(
    () => new Set(this.live().filter((a) => a.origin === 'teacher').map((a) => a.id)),
  );
  /** A note she just wrote for the student alone, until she answers or closes the line. */
  protected readonly justAdded = signal<UUID | null>(null);
  private readonly remembering = viewChildren(RememberNote);

  protected rememberAdded(id: UUID) {
    this.justAdded.set(null);
    const note = this.data.annotation(id);
    if (!note) return;
    const result = this.memory.remember(note.submission_id, note.kind, note.body);
    if (result === 'saved') {
      this.toldSaved.set(true);
      return;
    }
    this.askForOtherWords(id, note.body);
  }

  /** Words the AI cannot keep as they are: open the note, with the box to change them in. */
  private askForOtherWords(id: UUID, said: string) {
    this.tapRun(id);
    setTimeout(() => this.remembering().find((r) => r.noteId() === id)?.remember(said));
  }

  protected saveOwnComment() {
    const anchor = this.composing();
    const round = this.round();
    if (!anchor || !round) return;

    this.ownError.set(null);
    this.justAdded.set(null);
    if (this.ownFor() !== 'student') {
      if (!this.rememberOwn()) return;
      this.removed.set(null);
      this.toldSaved.set(true);
      if (this.ownFor() === 'ai') {
        this.cancelOwnComment();
        return;
      }
    }

    const written = this.data.addOwnAnnotation({
      submissionId: this.submission().id,
      roundId: round.id,
      anchor,
      kind: this.ownKind(),
      body: this.ownBody(),
    });

    if (!written) {
      this.selectionError.set('צריך לכתוב את ההערה.');
      return;
    }

    if (this.ownFor() === 'student') {
      this.removed.set(null);
      this.toldSaved.set(false);
      this.justAdded.set(written.id);
    }
    this.composing.set(null);
    this.ownBody.set('');
    this.selectionError.set(null);
    window.getSelection()?.removeAllRanges();

    // Shown landing. Without this the sentence simply acquires a faint tint at
    // the moment the selection disappears, which reads as nothing happening.
    this.reveal(written.id);
    // She is already at the sentence: there is nowhere to go back to.
    this.cameFrom.set(null);
  }

  protected cancelOwnComment() {
    this.ownError.set(null);
    this.composing.set(null);
    this.ownBody.set('');
    this.selectionError.set(null);
    window.getSelection()?.removeAllRanges();
  }

  // -- interaction ----------------------------------------------------------

  protected toggleSection(id: string) {
    const current = this.sections().find((s) => s.id === id)?.open ?? false;
    this.openSections.update((map) => ({ ...map, [id]: !current }));
  }

  /**
   * Tapping a highlight in the document. On mobile that opens the sheet; on
   * desktop the comment is already visible in the margin, so it just makes
   * sure its section is expanded.
   */
  protected tapRun(annotationId: UUID | null) {
    if (!annotationId) return;
    // On a wide screen the note is beside its sentence: pressing the sentence opens it there.
    this.activeId.set(annotationId);
    const section = this.sections().find((s) => s.comments.some((c) => c.id === annotationId));
    if (section) this.openSections.update((map) => ({ ...map, [section.id]: true }));
    if (!this.viewport.isDesktop()) this.sheetId.set(annotationId);
  }

  protected openSheet(id: UUID) {
    this.sheetId.set(id);
  }

  protected closeSheet() {
    this.sheetId.set(null);
  }

  protected decide(id: UUID, status: AnnotationStatus) {
    this.data.setAnnotationStatus(id, status);
    this.sheetId.set(null);
    if (this.editingId() === id) this.editingId.set(null);
    if (this.tellingId() === id) this.tellingId.set(null);
    this.toldSaved.set(false);
    this.justAdded.set(null);
    // A removed note leaves the screen, so the way back has to stay behind.
    this.removed.set(status === 'dismissed' ? id : null);
  }

  // -- saying something to the AI about a note --------------------------------

  /** The note she is writing to the AI about, and what she has typed so far. */
  protected readonly tellingId = signal<UUID | null>(null);
  protected readonly told = signal('');
  /** True once her words were saved, until she closes the line that says so. */
  protected readonly toldSaved = signal(false);

  protected startTelling(id: UUID) {
    this.told.set('');
    this.editingId.set(null);
    this.tellingId.set(id);
  }

  /**
   * Keeps what she said as a rule of hers, and removes the note or leaves it.
   *
   * Nothing is sent anywhere now. Her rules go with every later check in this
   * course, together with the name of the stage being checked, so "not here,
   * but from the proposal onward" is read by the model the next time it
   * drafts. She can read, change or delete it under the course's rules.
   */
  protected tell(id: UUID, keep: boolean) {
    const said = this.told().trim();
    const note = this.live().find((a) => a.id === id);
    if (!said || !note) return;

    const stage = this.data.assignmentById(this.submission().assignment_id)?.title ?? null;
    const saved = this.data.addCourseRule(
      ruleKindFor(note.kind),
      toldRule({ stage, note: note.ai_body ?? note.body, said, kept: keep }),
      'teacher',
    );
    if (!saved) return;

    this.tellingId.set(null);
    this.told.set('');
    if (keep) {
      this.sheetId.set(null);
      // Nothing was removed this time, whatever was removed before.
      this.removed.set(null);
    } else this.decide(id, 'dismissed');
    this.toldSaved.set(true);
  }

  /** The note she just removed, until she brings it back or moves on. */
  protected readonly removed = signal<UUID | null>(null);

  /** Taking a note off the paper does not make the AI forget it, and she is told so. */
  protected readonly removedLine = computed(() => {
    if (this.toldSaved()) return 'ההערה הוסרה, ומה שאמרת נשמר ל־AI.';
    const note = this.data.annotation(this.removed() ?? '');
    return note?.origin === 'teacher' && this.memory.ruleFor(note.submission_id, note.body)
      ? 'ההערה הוסרה מהעבודה. ה־AI עדיין זוכר אותה, ואפשר למחוק את זה ב״כללים וחומרים״.'
      : 'ההערה הוסרה.';
  });

  protected bringBack() {
    const id = this.removed();
    if (!id) return;
    this.removed.set(null);
    this.undo(id);
  }

  /** Asked once before approving many notes at a time. */
  protected readonly approvingRest = signal(false);

  /** Approves every note still waiting, as worded. Each can still be taken back. */
  protected approveRest() {
    for (const a of this.live().filter((x) => x.status === 'pending')) {
      this.data.setAnnotationStatus(a.id, 'accepted');
    }
    this.approvingRest.set(false);
    this.removed.set(null);
  }

  protected startEdit(id: UUID) {
    const annotation = this.live().find((a) => a.id === id);
    if (!annotation) return;
    this.draft.set(annotation.body);
    // The sheet stays open on mobile — that is where the editor appears.
    this.editingId.set(id);
  }

  protected saveEdit(id: UUID) {
    const text = this.draft().trim();
    const before = this.data.annotation(id);
    if (text) this.data.editAnnotation(id, text);
    this.editingId.set(null);
    this.sheetId.set(null);
    // What the AI remembers of her own note follows the new wording.
    if (text && before?.origin === 'teacher' && this.memory.follow(before, text) === 'personal') {
      this.askForOtherWords(id, text);
    }
  }

  protected cancelEdit() {
    this.editingId.set(null);
  }

  /**
   * Take back the last decision on a comment.
   *
   * Reveals it afterwards for the same reason saving one does: she needs to
   * see it land back among the undecided, or the button is indistinguishable
   * from one that did nothing.
   */
  protected undo(id: UUID) {
    this.data.undoDecision(id);
    this.sheetId.set(null);
    if (this.editingId() === id) this.editingId.set(null);
    this.reveal(id);
  }

  // -- drafting -------------------------------------------------------------

  protected async generate() {
    await this.generator.generate(this.submission().id);
  }

  /** She has read the restatement; the comments become hers to work through. */
  protected confirmBatch() {
    const round = this.round();
    if (round) this.generator.confirmBatch(round.id);
  }

  /** The pass was aimed wrong — drop it rather than make her sift it. */
  protected discardBatch() {
    const round = this.round();
    if (round) this.generator.discardBatch(round.id);
  }

  /**
   * The one primary action on the screen.
   *
   * It used to mark the submission `notes_sent` and return to the list, which
   * said the review had been sent when nothing had left the building. Now it
   * goes to the message itself: the draft, the wording, and the one place
   * anything is actually sent from.
   */
  /** Mailing is switched off in core/features.ts; the button says what it does. */
  protected readonly mailing = inject(FEATURE_FLAGS).mailing;

  protected send() {
    void this.router.navigate(['/communication', this.submission().id]);
  }

  // -- helpers --------------------------------------------------------------

  /**
   * How a marked span looks, by what has happened to its comment.
   *
   * `is-own` is not decoration. A drafted comment is loud while it waits for
   * her and recedes once she has dealt with it — she watched that happen. A
   * comment she wrote herself is `accepted` the moment it exists, so it would
   * otherwise appear straight into the quietest style, from nothing, with no
   * moment of it landing. Hers stays visible because she never sees it any
   * other way.
   */
  private stateClass(annotation: Annotation): string {
    if (annotation.status === 'resolved') return 'is-resolved';
    if (annotation.status === 'pending') return 'is-pending';
    return annotation.origin === 'teacher' ? 'is-own' : 'is-decided';
  }

  private toView(a: Annotation): ViewComment {
    return {
      id: a.id,
      kindLabel: KIND_LABEL[a.kind],
      kindClass: kindClass(a.kind),
      stateLabel: ANNOTATION_STATE_LABEL[a.status],
      quote: a.anchor.quote,
      body: a.body,
      short: a.body.split(/[.?!]/)[0],
      isPending: a.status === 'pending',
      isResolved: a.status === 'resolved',
      canUndo: this.data.canUndo(a.id),
      isOwn: a.origin === 'teacher',
      wasPosted: !!a.posted_comment_id,
    };
  }
}
