import { dualDateText } from '../../core/dates/hebrew-date';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { DataStore } from '../../core/data/data-store';
import { ParsedRubric, RubricError, readRubric } from '../../core/import/rubric';
import { AnnotationGenerator } from '../../core/ai/annotation-generator';
import { CriterionReply } from '../../core/ai/criterion-reply';
import { GradeSheet, buildGradeDocx, gradeDocxName } from '../../core/export/grade-docx';
import { isStartingSet } from '../../core/grading/categories';
import { groupByCategory } from '../../core/grading/entries';
import {
  ScoreDisplay,
  criterionKey,
  deltaLabel,
  finalGrade,
  scoreDisplay,
  scoreTotals,
  scoringReason,
  sectionTotals,
} from '../../core/grading/scoring';
import { GradingFormCategory, UUID } from '../../core/models';
import { KIND_LABEL, kindClass } from '../../core/presentation/annotation-kind';
import { PageHeader } from '../../shared/ui/page-header/page-header';
import { BidiText } from '../../shared/ui/bidi-text/bidi-text';
import { Working } from '../../shared/ui/working/working';

import { CountPipe, count } from '../../core/presentation/count';
/**
 * The teacher's internal grading form.
 *
 * Every line on it is a comment she already stood behind, in the words she
 * left on it. Nothing here is rewritten or summarised by a model: the form is
 * a second view of the review she has already done, sorted into her own
 * headings, which is what makes the Hebrew read like hers.
 *
 * Empty headings stay. "Nothing raised under סקירת ספרות" is a finding about
 * the paper, and tidying it away would hide it.
 */
@Component({
  selector: 'app-grading-forms',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CountPipe, PageHeader, RouterLink, BidiText, Working],
  templateUrl: './grading-forms.html',
  styleUrl: './grading-forms.scss',
})
export class GradingForms {
  protected dateText(value: string | null | undefined): string {
    return dualDateText(value) ?? '';
  }

  private readonly data = inject(DataStore);
  private readonly generator = inject(AnnotationGenerator);
  protected readonly replies = inject(CriterionReply);

  /**
   * The student whose form was asked for, from the address (`?of=`).
   *
   * The button beside her name in the list of students sends this. Without it
   * the screen opened on whichever paper came first, and she had to find the
   * student again in a list she had just picked her from.
   */
  readonly of = input<string>();

  /** Which submission's form is on screen. Defaults to the first with work on it. */
  private readonly selected = signal<UUID | null>(null);

  /**
   * Which sections she has opened.
   *
   * Closed by default, and that is the request: "make the front end of it
   * clean but an option to click on a drop down to show the details". What she
   * needs at a glance is four section totals and a final grade; seventeen
   * criteria and their comments are what she opens when she disagrees with
   * one of them.
   */
  private readonly opened = signal<ReadonlySet<string>>(new Set());

  // -- her rubric -----------------------------------------------------------
  //
  // Seventeen criteria and their point values, read out of the form she
  // already marks against. Typing them by hand is seventeen chances to be
  // quietly wrong, and a rubric that is nearly hers scores every paper off by
  // an amount nobody notices.

  protected readonly reading = signal(false);
  protected readonly rubricError = signal<string | null>(null);
  protected readonly rubric = signal<ParsedRubric | null>(null);
  protected readonly importedCount = signal<number | null>(null);
  protected readonly rubricFile = signal<string | null>(null);

  /** The criteria grouped under her section headings, for the preview. */
  protected readonly rubricSections = computed(() => {
    const parsed = this.rubric();
    if (!parsed) return [];

    const order: string[] = [];
    const bySection = new Map<string, { name: string; points: number }[]>();

    for (const criterion of parsed.criteria) {
      const key = criterion.section || 'ללא פרק';
      if (!bySection.has(key)) {
        bySection.set(key, []);
        order.push(key);
      }
      bySection.get(key)!.push({
        name: `${criterion.code} ${criterion.name}`,
        points: criterion.maxPoints,
      });
    }

    return order.map((name) => ({
      name,
      criteria: bySection.get(name)!,
      points: bySection.get(name)!.reduce((sum, c) => sum + c.points, 0),
    }));
  });

  /** The rubric the course is actually scored against, once one is saved. */
  protected readonly savedRubric = computed(() =>
    this.data.gradingCategories().filter((c) => c.active && c.max_points !== null),
  );

  protected readonly savedTotal = computed(() =>
    this.savedRubric().reduce((sum, c) => sum + (c.max_points ?? 0), 0),
  );

  protected readonly weights = computed(() => this.data.course()?.grade_weights ?? []);

  protected async chooseRubric(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.reading.set(true);
    this.rubricError.set(null);
    this.importedCount.set(null);
    this.rubric.set(null);
    this.rubricFile.set(file.name);

    try {
      this.rubric.set(await readRubric(await file.arrayBuffer()));
    } catch (error) {
      this.rubricError.set(
        error instanceof RubricError ? error.hebrew : 'לא הצלחתי לקרוא את הקובץ.',
      );
    } finally {
      this.reading.set(false);
    }
  }

  protected saveRubric() {
    const parsed = this.rubric();
    if (!parsed) return;

    const added = this.data.importRubric({ criteria: parsed.criteria, weights: parsed.weights });
    if (!added) {
      this.rubricError.set('צריך קורס פתוח לשייך אליו את הטופס.');
      return;
    }

    this.importedCount.set(added);
    this.rubric.set(null);
  }

  protected discardRubric() {
    this.rubric.set(null);
    this.rubricError.set(null);
    this.rubricFile.set(null);
  }

  protected readonly submissions = computed(() =>
    this.data.courseSubmissions().map((s) => ({
      id: s.id,
      name: this.data.studentName(s.student_id),
      // A student has a paper per stage: the name alone does not say which form.
      stage: this.data.assignmentById(s.assignment_id)?.title ?? '',
      lines: this.data.gradingEntries().filter((e) => e.submission_id === s.id).length,
    })),
  );

  protected readonly submissionId = computed(() => {
    const chosen = this.selected();
    if (chosen) return chosen;

    // Her own papers first: the one with lines on its form, else her latest.
    const student = this.of();
    if (student) {
      const hers = this.data.courseSubmissions().filter((s) => s.student_id === student);
      const lined = hers.find((s) => this.submissions().find((x) => x.id === s.id)?.lines);
      const paper = lined ?? hers[hers.length - 1];
      if (paper) return paper.id;
    }
    // Nobody chosen and several to choose from: ask, rather than open somebody's
    // form at random with no sign of why it is that one.
    if (this.students().length > 1 || student) return null;
    const withLines = this.submissions().find((s) => s.lines > 0);
    return withLines?.id ?? this.submissions()[0]?.id ?? null;
  });

  protected readonly student = computed(() => {
    const id = this.submissionId();
    const submission = id ? this.data.submission(id) : undefined;
    return submission ? this.data.studentName(submission.student_id) : '';
  });

  protected readonly groups = computed(() => {
    const id = this.submissionId();
    if (!id) return [];

    const entries = this.data.gradingEntries().filter((e) => e.submission_id === id);
    const annotations = this.data.annotations();

    return groupByCategory(entries, this.data.gradingCategories()).map((group) => ({
      id: group.category.id,
      name: group.category.name,
      description: group.category.description,
      entries: group.entries.map((entry) => {
        const annotation = annotations.find((a) => a.id === entry.annotation_id);
        return {
          id: entry.id,
          // What the line was derived from, so she can get back to where it
          // sits in the paper. Null for a line she wrote herself, which came
          // from no comment and has nowhere to go.
          annotationId: annotation?.id ?? null,
          body: entry.body,
          // The student's own words the line came from — the form stays
          // anchored to the paper rather than floating free of it.
          quote: annotation?.anchor.quote ?? null,
          kindLabel: annotation ? KIND_LABEL[annotation.kind] : null,
          kindClass: annotation ? kindClass(annotation.kind) : '',
          fromTeacher: entry.origin === 'teacher' || entry.edited_by_teacher,
        };
      }),
    }));
  });

  /**
   * Whether the headings on screen are hers or a starting point.
   *
   * Said out loud, because the alternative is seven constants presented as
   * though they had been derived from her past years' forms. A form that looks
   * learned and isn't is worse than an empty one: it invites her to trust a
   * grouping nobody chose.
   */
  protected readonly startingHeadings = computed(() =>
    isStartingSet(this.data.gradingCategories()),
  );

  protected readonly total = computed(() =>
    this.groups().reduce((sum, group) => sum + group.entries.length, 0),
  );

  protected readonly subtitle = computed(() => {
    const lines = this.total();
    if (!lines) {
      return 'הטופס נבנה מההערות שאישרת בבדיקה. עוד לא אישרת אף אחת בעבודה הזו.';
    }
    return `${lines === 1 ? 'שורה אחת' : `${lines} שורות`} — כולן מההערות שאישרת, בניסוח שלך.`;
  });

  // -- the score ------------------------------------------------------------
  //
  // Everything below was computed already and never shown. She asked for the
  // two numbers she reads off a marked form — "3/4 or 75%" — and the total at
  // the bottom of it.

  private readonly scores = computed(() => {
    const id = this.submissionId();
    return id ? this.data.criterionScores(id) : [];
  });

  /** Her rubric criteria in her own order, section by section. */
  private readonly scored = computed(() => {
    // A paper of a task with its own rubric is scored against that one.
    const id = this.submissionId();
    const paper = id ? this.data.submission(id) : null;
    return this.data.rubricFor(paper?.assignment_id).filter((c) => c.max_points !== null);
  });

  protected readonly totals = computed(() => scoreTotals(this.scored(), this.scores()));

  /**
   * The form as she reads it: sections that show a subtotal, opening onto the
   * criteria underneath.
   *
   * Both a fraction and a percentage on every line, because they answer
   * different questions — `3/4` is what she writes down and what a student
   * argues with, `75%` is what makes criteria worth 3 and 18 comparable.
   */
  protected readonly sections = computed(() => {
    const scores = this.scores();
    const byCategory = new Map(scores.map((s) => [s.category_id, s]));
    const groups = new Map(this.groups().map((g) => [g.id, g]));
    const subtotals = new Map(sectionTotals(this.scored(), scores).map((t) => [t.name, t]));
    const open = this.opened();

    const order: string[] = [];
    const rows = new Map<string, ReturnType<typeof criterionRow>[]>();

    const criterionRow = (category: GradingFormCategory) => {
      const score = byCategory.get(category.id);
      const group = groups.get(category.id);

      return {
        id: category.id,
        key: criterionKey(category),
        name: category.name,
        maxPoints: category.max_points,
        /** Null renders as "טרם", never as 0/4 — those mean opposite things. */
        display: scoreDisplay(score?.points ?? null, category.max_points),
        /**
         * A score the model proposed and she has not confirmed. Her own
         * suggestion was a colour; it is a word as well, because a colour
         * alone is a thing you have to be told the meaning of once.
         */
        draft: score?.status === 'draft',
        updatedAt: score?.updated_at ?? null,
        /** What moved since the round before, and why. */
        delta: score ? deltaLabel(score) : null,
        changeNote: score?.change_note ?? null,
        /**
         * Why this criterion got this score, in the model's words.
         *
         * "כדי שנוכל לעקוב אחרי הרציונל שלו בכל אחד מהציונים שנותן". Shown as
         * the model's reasoning and never as hers — this screen is otherwise
         * built entirely from sentences she wrote, and one that is not has to
         * say so.
         */
        rationale: score?.rationale ?? null,
        /**
         * True when she has changed the score since the explanation was
         * written. An explanation of 5 under a 7 she typed herself is worse
         * than none: it reads as a justification of her own number, in a voice
         * that never made that judgement.
         */
        rationaleStale:
          !!score?.rationale &&
          score.rationale_points !== null &&
          score.rationale_points !== score.points,
        rationaleFor: score?.rationale_points ?? null,
        /** The argument so far, oldest first. */
        thread: score?.discussion ?? [],
        /** True while it is her move — the model has not been asked yet. */
        awaitingModel: score?.discussion.at(-1)?.role === 'teacher',
        /** 2.2 and 4.2 — hers to judge, never the model's. */
        mine: category.manual_only,
        entries: group?.entries ?? [],
      };
    };

    for (const category of this.scored()) {
      const name = category.section ?? 'ללא פרק';
      if (!rows.has(name)) {
        order.push(name);
        rows.set(name, []);
      }
      rows.get(name)!.push(criterionRow(category));
    }

    return order.map((name) => ({
      name,
      open: open.has(name),
      subtotal: subtotals.get(name)?.display ?? null,
      awaiting: subtotals.get(name)?.awaiting ?? 0,
      criteria: rows.get(name)!,
    }));
  });

  /**
   * Her own number on a criterion.
   *
   * The reason ציון העבודה never appeared. The paper's score is deliberately
   * withheld until every criterion carries one — a total out of the part she
   * has read so far is not the paper's grade — and two of her seventeen, 2.2
   * and 4.2, are hers alone to judge and can never be filled by the model. So
   * the total was unreachable by construction: the app was waiting for numbers
   * it had given her no way to enter.
   *
   * `setCriterionScore` has existed and been tested since the rubric import
   * landed. Nothing called it. Which is the third time on this screen, and the
   * reason the form looked broken rather than unfinished.
   *
   * It also makes every score editable, which she asked for outright: "אם אני
   * רוצה לשנות הערה או לשנות משהו".
   */
  protected setScore(categoryId: UUID, maxPoints: number | null, raw: string) {
    const id = this.submissionId();
    if (!id) return;

    const trimmed = raw.trim();
    // Emptied means "not scored", which is not a zero and must be able to go
    // back to being nothing.
    if (trimmed === '') {
      this.data.setCriterionScore(id, categoryId, null);
      return;
    }

    const points = Number(trimmed);
    if (!Number.isFinite(points) || points < 0) return;
    if (maxPoints !== null && points > maxPoints) return;

    this.data.setCriterionScore(id, categoryId, points);
  }

  /**
   * What is still standing between her and a paper score, in her terms.
   *
   * "2 סעיפים" is not useful when both are ones only she can fill: she would
   * wait for the model to do it. Named, so she knows the next move is hers.
   */
  protected readonly blocking = computed(() => {
    const totals = this.totals();
    if (totals.complete) return null;

    // The name, not `key`. The key is the model's matching handle: her number
    // when the heading starts with one, and the row's database id when it does
    // not — so on any unnumbered rubric this sentence used to read out UUIDs.
    // Her numbered headings carry the number in the name anyway.
    const mine = this.sections()
      .flatMap((section) => section.criteria)
      .filter((criterion) => criterion.mine && !criterion.display)
      .map((criterion) => criterion.name);

    if (totals.awaiting > 0) {
      return count(totals.awaiting, {
        one: 'נותר סעיף אחד שהמערכת עוד לא ניקדה.',
        two: 'נותרו שני סעיפים שהמערכת עוד לא ניקדה.',
        many: 'נותרו # סעיפים שהמערכת עוד לא ניקדה.',
      });
    }
    if (mine.length) {
      return `נשארו רק הסעיפים שרק את מנקדת: ${mine.join(', ')}. אחרי שתמלאי אותם יופיע ציון העבודה.`;
    }
    return null;
  });

  // -- the argument ---------------------------------------------------------
  //
  // "make the 'להגיב להסבר' a back and forth conversation and give it the
  // option to change the score there." One round was a comment box; several
  // is a discussion she can follow back afterwards and see how the mark moved.

  /** Which criterion's composer is open. One at a time. */
  private readonly replyingTo = signal<UUID | null>(null);
  protected readonly replyDraft = signal('');

  protected isReplying(categoryId: UUID): boolean {
    return this.replyingTo() === categoryId;
  }

  protected startReply(categoryId: UUID) {
    this.replyDraft.set('');
    this.replyingTo.set(categoryId);
  }

  protected cancelReply() {
    this.replyingTo.set(null);
    this.replyDraft.set('');
  }

  /**
   * Adds her turn to the thread.
   *
   * Appended, never rewritten: an exchange she can edit after the fact is not
   * a record of how the mark was arrived at, it is a draft of one.
   */
  protected saveReply(categoryId: UUID) {
    const id = this.submissionId();
    if (!id) return;

    this.data.addDiscussionTurn(id, categoryId, {
      role: 'teacher',
      text: this.replyDraft(),
    });
    this.cancelReply();
  }

  /** Starts the argument over, for one she would rather not keep. */
  protected clearThread(categoryId: UUID) {
    const id = this.submissionId();
    if (id) this.data.clearDiscussion(id, categoryId);
  }

  /**
   * Her setting the score from inside the conversation.
   *
   * She asked for it here rather than only in the row above, and it belongs
   * here: the number is what the argument is about, and changing it mid-thread
   * is a move in the argument. Recorded as a turn so the thread shows which
   * sentence moved the mark.
   */
  protected setScoreFromThread(categoryId: UUID, maxPoints: number | null, raw: string) {
    const id = this.submissionId();
    if (!id) return;

    const trimmed = raw.trim();
    const points = trimmed === '' ? null : Number(trimmed);
    if (points !== null && (!Number.isFinite(points) || points < 0)) return;
    if (points !== null && maxPoints !== null && points > maxPoints) return;

    this.data.setCriterionScore(id, categoryId, points);
    this.data.addDiscussionTurn(id, categoryId, {
      role: 'teacher',
      text: points === null ? 'הורדתי את הניקוד בינתיים.' : `קבעתי ${points}.`,
      points,
    });
  }

  /**
   * Ask the model to answer her note on this criterion.
   *
   * Only offered once she has written something — there is nothing to answer
   * otherwise, and a button that sends an empty objection would come back with
   * the model restating itself at length.
   */
  protected async askModel(categoryId: UUID) {
    const id = this.submissionId();
    const category = this.scored().find((c) => c.id === categoryId);
    if (!id || !category) return;

    await this.replies.ask(id, category);
  }

  protected toggle(section: string) {
    this.opened.update((open) => {
      const next = new Set(open);
      if (!next.delete(section)) next.add(section);
      return next;
    });
  }

  // -- the final grade ------------------------------------------------------

  /**
   * The paper's own score, out of 100.
   *
   * Only once every criterion is in. A paper scored to 71 of the 78 points so
   * far marked is not "71" — showing it as the paper's grade would understate
   * a good paper by whatever is still unread.
   */
  protected readonly paperScore = computed(() => {
    const totals = this.totals();
    return totals.complete ? scoreDisplay(totals.points, totals.outOf) : null;
  });

  /**
   * Her weighting, read out of the same document as the rubric: 65 / 10 / 25.
   *
   * Matched to a part by keyword rather than by position, with position as the
   * fallback — a form that lists them in another order should still compose
   * the right grade.
   */
  /**
   * The student's whole form: every section of the one rubric at the score it
   * stands at now, across all her papers.
   *
   * A stage is scored on the sections it covers, and a section checked again
   * at a later stage takes the later score, because "שלב בנוי על שלב". The
   * paper's part of the final grade is this form's total, once every section
   * has a score; until then it says how many are still open.
   *
   * The final grade belongs to the student, not to one of her papers, so it is
   * the same whichever stage she opens, and the presentation she types is
   * kept on all her papers alike.
   */
  protected readonly standing = computed(() => {
    const id = this.submissionId();
    const submission = id ? this.data.submission(id) : undefined;
    const task = submission && this.data.assignmentById(submission.assignment_id);
    if (!submission || !task) return null;

    const tasks = this.data.assignmentsOf(task.course_id);
    const ids = new Set(tasks.map((t) => t.id));
    const hers = this.data
      .submissions()
      .filter((p) => p.student_id === submission.student_id && ids.has(p.assignment_id));
    const form = this.data.formStanding(submission.student_id, task.course_id);

    return {
      ...form,
      hers,
      stage: task.title,
      /** True when this paper's stage is checked on part of the form, not all of it. */
      partOfForm: form.several && this.scored().length < form.rows.length,
      // What she typed, on whichever of her papers it was typed.
      presentation: hers.find((p) => p.presentation_score !== null)?.presentation_score ?? null,
      ongoing: hers.find((p) => p.ongoing_score !== null)?.ongoing_score ?? null,
    };
  });

  protected readonly gradeParts = computed(() => {
    const standing = this.standing();

    return this.weights().map((weight, index) => {
      const name = weight.name;
      const isPaper = name.includes('עבוד') || (index === 0 && !name.includes('פרזנט'));
      const isPresentation = name.includes('פרזנט') || name.includes('מצגת');

      /**
       * The paper enters the weighting as a percentage, not as its raw points.
       *
       * Her own rubric totals exactly 100, so the two coincide and this looks
       * like a distinction without a difference — until a form that totals
       * anything else is imported, at which point raw points would compose a
       * grade out of nowhere. A test on a 4-point rubric caught it.
       */
      const value = isPaper
        ? (standing?.percent ?? null)
        : isPresentation
          ? (standing?.presentation ?? null)
          : (standing?.ongoing ?? null);

      /** Where the paper's number comes from, said under it. */
      const note =
        isPaper && standing?.several
          ? standing.open
            ? count(standing.open, {
                one: 'סעיף אחד בטופס עוד לא נבדק',
                two: 'שני סעיפים בטופס עוד לא נבדקו',
                many: '# סעיפים בטופס עוד לא נבדקו',
              })
            : 'לפי הציון האחרון בכל סעיף של הטופס'
          : null;

      return {
        name,
        percent: weight.percent,
        value,
        note,
        /** Margin can only know the paper. The other two she types. */
        field: isPaper ? null : isPresentation ? ('presentation' as const) : ('ongoing' as const),
      };
    });
  });

  /**
   * The grade, or nothing.
   *
   * `finalGrade` returns null while any part is missing, and that null is
   * shown as a list of what is still open rather than as a number — two
   * thirds of a weighted grade is a wrong grade, not a draft of one.
   */
  protected readonly final = computed(() =>
    finalGrade({
      weights: this.weights(),
      parts: Object.fromEntries(this.gradeParts().map((p) => [p.name, p.value])),
    }),
  );

  protected readonly missingParts = computed(() =>
    this.gradeParts().filter((p) => p.value === null),
  );

  protected setPart(field: 'presentation' | 'ongoing', raw: string) {
    const papers = this.standing()?.hers ?? [];
    if (!papers.length) return;

    const trimmed = raw.trim();
    // Cleared, not zeroed. Emptying the box must put it back to "not entered".
    const parsed = trimmed === '' ? null : Number(trimmed);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0 || parsed > 100)) return;

    // On every paper of hers, so it is the same whichever stage she opens.
    for (const paper of papers) {
      this.data.updateSubmission(paper.id, {
        [field === 'presentation' ? 'presentation_score' : 'ongoing_score']: parsed,
      });
    }
  }

  // -- the export -----------------------------------------------------------

  /**
   * The filled form as a `.docx` she can edit.
   *
   * Asked whether the Word file mattered or the screen would do, she said the
   * file: "ברור שהכי טוב שיהיה הטופס מוכן ורק אני אערוך על הטופס ואני אוכל
   * להוריד אותו". So the export produces a document, not a print stylesheet —
   * the point is that she can change a number in it and send it on.
   */
  protected exportForm() {
    const bytes = buildGradeDocx(this.sheet());

    const blob = new Blob([bytes as unknown as BlobPart], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = gradeDocxName(this.sheet());
    link.click();
    // Freed on the next turn of the loop; revoking immediately races the
    // download in Safari and the file arrives empty.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /**
   * Everything the document needs, and nothing from the DOM.
   *
   * Built here rather than inside the export so the shape the writer takes is
   * plain data — a test can hand it a half-scored paper without standing up a
   * component, which is how the "never print a zero" rule is actually pinned
   * down.
   */
  private sheet(): GradeSheet {
    const id = this.submissionId();
    const submission = id ? this.data.submission(id) : undefined;
    const paper = this.paperScore();
    const standing = this.standing();

    /**
     * With stages, the document is her whole form as it stands, not one
     * stage's sections: a stage has no grade of its own to print.
     */
    if (standing?.several) {
      const names: string[] = [];
      for (const row of standing.rows) {
        const name = row.section ?? 'ללא פרק';
        if (!names.includes(name)) names.push(name);
      }
      return {
        student: this.student() || 'עבודה',
        work: null,
        exportedAt: new Date(),
        sections: names.map((name) => {
          const rows = standing.rows.filter((r) => (r.section ?? 'ללא פרק') === name);
          const complete = rows.every((r) => r.now);
          const points = rows.reduce((sum, r) => sum + (r.now?.points ?? 0), 0);
          const outOf = rows.reduce((sum, r) => sum + r.maxPoints, 0);
          return {
            name,
            points: complete ? points : null,
            outOf: complete ? outOf : null,
            percent: complete && outOf ? Math.round((points / outOf) * 100) : null,
            criteria: rows.map((r) => ({
              name: r.name,
              maxPoints: r.maxPoints,
              points: r.now?.points ?? null,
              percent: r.now ? Math.round((r.now.points / r.maxPoints) * 100) : null,
              mine: r.manual,
              note: r.now ? `נבדק בשלב ${r.now.stage}` : null,
              rationale: null,
              teacherNote: null,
            })),
          };
        }),
        paper:
          standing.percent !== null
            ? { points: standing.points, outOf: standing.outOf, percent: Math.round(standing.percent) }
            : null,
        parts: this.gradeParts().map((part) => ({
          name: part.name,
          percent: part.percent,
          value: part.value,
        })),
        final: this.final(),
      };
    }

    return {
      student: this.student() || 'עבודה',
      work: submission?.title ?? null,
      exportedAt: new Date(),
      sections: this.sections().map((section) => ({
        name: section.name,
        points: section.subtotal?.points ?? null,
        outOf: section.subtotal?.outOf ?? null,
        percent: section.subtotal?.percent ?? null,
        criteria: section.criteria.map((criterion) => ({
          name: criterion.name,
          maxPoints: criterion.maxPoints,
          points: criterion.display?.points ?? null,
          percent: criterion.display?.percent ?? null,
          mine: criterion.mine,
          note: criterion.changeNote,
          // Not carried when she has since moved the score: on paper, away
          // from the screen that says so, it would read as justifying her
          // number rather than the one it was written for.
          rationale: criterion.rationaleStale ? null : criterion.rationale,
          /**
           * Her last word in the argument, not the whole thread.
           *
           * The document is her form, not a transcript: what belongs on it is
           * the position she settled on. The exchange that got her there is on
           * screen for whoever wants to follow it.
           */
          teacherNote:
            [...criterion.thread].reverse().find((t) => t.role === 'teacher')?.text ?? null,
        })),
      })),
      paper: paper ? { points: paper.points, outOf: paper.outOf, percent: paper.percent } : null,
      parts: this.gradeParts().map((part) => ({
        name: part.name,
        percent: part.percent,
        value: part.value,
      })),
      final: this.final(),
    };
  }

  // -- why there are no numbers, and what to do about it --------------------
  //
  // The machinery to score a round has existed since the rubric import landed
  // and no screen ever reached it. What she saw was seventeen rows of
  // "טרם נוקד" with no explanation and no way forward, which reads as a broken
  // page rather than as a decision the app made about her paper.

  private readonly round = computed(() => {
    const id = this.submissionId();
    return id ? this.data.roundFor(id) : undefined;
  });

  /**
   * Said out loud, in her words.
   *
   * "הוגשו 840 מילים בלבד, אז בשלב הזה יש הערות ואין ניקוד" is a finding about
   * the submission. An empty column is not — it is indistinguishable from a
   * bug, and she would have no reason to guess which one she was looking at.
   */
  protected readonly whyUnscored = computed(() => scoringReason(this.round()));

  /** True when the rubric is loaded but nothing on it has been scored yet. */
  protected readonly nothingScored = computed(
    () => this.sections().length > 0 && this.totals().scored === 0,
  );

  protected readonly working = this.generator.isGenerating;

  /**
   * Why the last attempt produced nothing.
   *
   * Without this the button simply un-presses after a minute and the page is
   * unchanged, which is indistinguishable from the scoring being broken — and
   * she has no way to tell a missing document apart from a deploy that never
   * happened apart from the model timing out. The generator has carried the
   * message all along; no screen but the review one ever read it.
   */
  protected readonly failure = computed(() => {
    const state = this.generator.state();
    return state.phase === 'error' ? state : null;
  });

  /** Set once she has actually run a pass from this screen. */
  private readonly ran = signal(false);

  /**
   * Nothing came back, and nothing broke either.
   *
   * The pass can succeed and still produce no numbers, in two ways that look
   * identical on screen and need opposite fixes: the model returned no scores
   * at all, or it returned scores whose keys match nothing on her rubric and
   * every one was dropped. Neither is an error and neither may be dressed as
   * one — but leaving them silent is what makes the button look dead.
   */
  protected readonly emptyRun = computed(() => {
    if (!this.ran() || this.working() || this.failure()) return null;

    const scoring = this.generator.state().scoring;
    if (!scoring) return null;

    if (scoring.returned === 0) {
      return 'הריצה הסתיימה בלי שגיאה, אבל המודל לא החזיר ניקוד לאף סעיף.';
    }
    if (scoring.kept === 0) {
      /**
       * The keys it actually sent, named.
       *
       * Without them this says a mismatch happened and gives nothing to act
       * on — which cost three rounds of guessing at what the model was
       * answering with. Two examples are enough to see the shape.
       */
      const saw = scoring.unmatched.slice(0, 2).join('", "');
      return (
        `המודל החזיר ${scoring.returned} ציונים, אבל אף אחד מהם לא התאים לסעיפים שבטופס שלך` +
        (saw ? ` (הוא ענה על "${saw}").` : '.')
      );
    }

    /**
     * It read the paper and judged that nothing can be scored yet.
     *
     * A finding, not a fault, and the expected one for an early draft — "הפרק
     * לא נכתב עדיין" is the answer she asked the model to give rather than a
     * low mark. Said explicitly because the screen is otherwise identical to
     * the run having failed, and she would reasonably press the button again.
     */
    if (this.totals().scored === 0) {
      return `המודל עבר על ${scoring.kept} הסעיפים וקבע שאין עדיין בסיס לנקד אף אחד מהם. זה לא כשל — כך נראית עבודה בתחילת הדרך.`;
    }

    return null;
  });

  /**
   * Score this round now.
   *
   * Turns scoring on for the round first — she asked for it, which is a
   * stronger signal than the word-count estimate and is remembered as hers —
   * and then runs the pass that actually produces the numbers. Both, because
   * either alone leaves her where she started: the toggle without the run
   * changes nothing on screen, and the run without the toggle sends an empty
   * rubric and comes back with nothing to show.
   */
  protected async scoreNow() {
    const id = this.submissionId();
    const round = this.round();
    if (!id || !round) return;

    if (round.scoring !== 'scored') this.data.setRoundScoring(round.id, 'scored');

    this.ran.set(false);
    await this.generator.generate(id);
    this.ran.set(true);
  }

  /** Back to comments only, if she decides the paper is too early after all. */
  protected commentsOnly() {
    const round = this.round();
    if (round) this.data.setRoundScoring(round.id, 'comments_only');
  }

  protected select(id: UUID) {
    this.selected.set(id);
  }

  // -- whose form, chosen from a list ---------------------------------------

  /** Every student with a paper in the course, by name. */
  protected readonly students = computed(() => {
    const seen = new Map<string, string>();
    for (const s of this.data.courseSubmissions()) {
      if (!seen.has(s.student_id)) seen.set(s.student_id, this.data.studentName(s.student_id));
    }
    return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'he'));
  });

  protected readonly currentStudent = computed(() => {
    const id = this.submissionId();
    return this.data.courseSubmissions().find((s) => s.id === id)?.student_id ?? null;
  });

  protected readonly currentName = computed(() => {
    const id = this.currentStudent();
    return id ? this.data.studentName(id) : '';
  });

  /** A student asked for in the address who has nothing handed in yet. */
  protected readonly asked = computed(() => {
    const student = this.of();
    return student && !this.currentStudent() ? this.data.studentName(student) : '';
  });

  /** Her papers, one per stage, in the course's order of stages. */
  protected readonly herPapers = computed(() => {
    const student = this.currentStudent();
    const order = new Map(this.data.tasks().map((t, i) => [t.id, i]));
    return this.data
      .courseSubmissions()
      .filter((s) => s.student_id === student)
      .sort((a, b) => (order.get(a.assignment_id) ?? 999) - (order.get(b.assignment_id) ?? 999))
      .map((s) => ({ id: s.id, stage: this.data.assignmentById(s.assignment_id)?.title ?? '' }));
  });

  protected readonly currentStage = computed(
    () => this.herPapers().find((p) => p.id === this.submissionId())?.stage ?? '',
  );

  /** Another student: her paper with lines on its form, else her latest. */
  protected selectStudent(studentId: string) {
    const hers = this.data.courseSubmissions().filter((s) => s.student_id === studentId);
    const lined = hers.find((s) => this.submissions().find((x) => x.id === s.id)?.lines);
    const paper = lined ?? hers[hers.length - 1];
    if (paper) this.selected.set(paper.id);
  }

  protected readonly allOpen = computed(() => {
    const names = this.sections().map((s) => s.name);
    return names.length > 0 && names.every((n) => this.opened().has(n));
  });

  /** Every section open at once, to see the whole form; or all shut again. */
  protected toggleAll() {
    this.opened.set(this.allOpen() ? new Set() : new Set(this.sections().map((s) => s.name)));
  }
}
