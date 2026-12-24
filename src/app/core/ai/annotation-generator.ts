import { Injectable, computed, inject, signal } from '@angular/core';

import { DataStore } from '../data/data-store';
import { criterionKey, resolveScores, scoringMode } from '../grading/scoring';
import { newId } from '../ids';
import {
  Annotation,
  DocumentBlock,
  LearningFeedbackLog,
  Submission,
  SubmissionRound,
  UUID,
} from '../models';
import { FunctionError, TRANSPORT_MESSAGES, callFunction } from '../supabase/function-call';
import { SupabaseService } from '../supabase/supabase';
import { ruleAsSent } from '../learning/told';
import { ResolvedAnnotation, resolveAnnotations } from './anchor-resolver';
import {
  AnnotateRequest,
  AnnotateResponse,
  DraftAnnotation,
  DraftScore,
  GENERATED_KINDS,
} from './contract';

export type GenerationPhase = 'idle' | 'generating' | 'error';

export interface GenerationState {
  phase: GenerationPhase;
  /** Hebrew, teacher-facing. */
  message: string | null;
  /** The raw failure, for the small print. Null when there is nothing to add. */
  detail: string | null;
  /** Comments whose quote didn't resolve — worth surfacing, not hiding. */
  discarded: number;
  /**
   * What the scoring half of the pass did, when the round was scored at all.
   *
   * Null when scoring was never asked for. Otherwise `returned` is how many
   * scores the model sent and `kept` how many survived matching against her
   * rubric — and the gap between them is the failure that is otherwise
   * completely silent. A model that answers with keys her form does not use
   * has every score dropped, and the screen is left exactly as it was, which
   * she can only read as the button not working.
   */
  scoring: { returned: number; kept: number; unmatched: string[] } | null;
  /** Which part of a long paper is being read now. Absent for a short one. */
  progress?: { part: number; total: number } | null;
  /** The draft is done and is being read a second time against her rules. */
  checking?: boolean;
  /** How many drafted notes that second reading left out. */
  filtered?: number;
}

const IDLE: GenerationState = {
  phase: 'idle',
  message: null,
  detail: null,
  discarded: 0,
  scoring: null,
};

/**
 * What the teacher is told when a batch fails, by the code the Edge Function
 * returned. Codes live server-side, wording lives here — the same split as
 * `DriveError`.
 *
 * `safety_blocked` matters more than it looks: SEL coursework legitimately
 * discusses distress, self-harm and family difficulty, and a content filter
 * will occasionally stop on it. She needs to know the document is fine and the
 * automatic pass isn't — not to be left wondering what she did wrong.
 */
export const FAILURE_MESSAGES: Record<string, string> = {
  safety_blocked:
    'חלק מהעבודה הזו לא עבר עיבוד אוטומטי. אין בזה כלום על העבודה עצמה — פשוט תעברי עליה ישירות.',
  rate_limited: 'יותר מדי בקשות ברצף. אפשר לנסות שוב עוד רגע.',
  daily_cap: 'נגמרה המכסה היומית של ניסוח ההערות. אפשר לנסות שוב מחר.',
  /**
   * Never says "try again". Nothing here is waiting for anything, and the
   * previous wording sent a teacher round the same failing button for an
   * afternoon.
   */
  credits_exhausted:
    'נגמרו הקרדיטים בחשבון ה־Gemini. צריך לטעון קרדיטים ב־AI Studio (ai.studio/projects) — המתנה לא תעזור כאן.',
  key_rejected:
    'המפתח לא התקבל אצל Google. אפשר לבדוק אותו במסך "הסגנון שלי", או למחוק אותו ולחזור למפתח המשותף.',
  // Deliberately does not say "try again in a minute": the next attempt is
  // the same size and fails the same way, so that advice would be a lie she
  // could follow all afternoon.
  token_cap:
    'העבודה ארוכה מדי למכסת החינם בבקשה אחת. אפשר לנקד סבב קצר יותר, או לעבור למכסה בתשלום.',
  bad_response: 'התשובה שהתקבלה לא הייתה שלמה. אפשר לנסות שוב.',
  generation_failed: 'משהו השתבש בניסוח ההערות. אפשר לנסות שוב.',
  // Not a failure — it was slow. Worth saying so, because "try again" is the
  // right advice here and the wrong advice for most of the others.
  timed_out:
    'הניסוח לקח יותר מדי זמן והופסק. זה קורה בעבודות ארוכות — אפשר לנסות שוב, ובדרך כלל הפעם השנייה עוברת.',
};

const FALLBACK_MESSAGE = FAILURE_MESSAGES['generation_failed'];

/**
 * How much of a paper goes to the model in one request.
 *
 * Her final papers run 25 to 40 pages, and one request for all of it is the
 * one that failed: too much to read and too many comments to write back inside
 * the time and room a single answer gets. So a long paper is read in parts of
 * about this many words and the comments are put together here.
 *
 * A paper up to `SINGLE_REQUEST_WORDS` still goes whole, exactly as before.
 */
export const PART_WORDS = 2500;
export const SINGLE_REQUEST_WORDS = 3500;

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** Cuts a paper into consecutive parts, never inside a paragraph. */
export function splitIntoParts<T extends { type: string; text: string }>(
  blocks: readonly T[],
  partWords = PART_WORDS,
  singleWords = SINGLE_REQUEST_WORDS,
): T[][] {
  const total = blocks.reduce((sum, b) => sum + words(b.text), 0);
  if (total <= singleWords) return [[...blocks]];

  const parts: T[][] = [];
  let current: T[] = [];
  let count = 0;

  for (const block of blocks) {
    const size = words(block.text);
    if (current.length && count + size > partWords) {
      // A heading belongs with the text under it, not at the foot of a part.
      const trailing: T[] = [];
      while (current.length > 1 && current[current.length - 1].type === 'heading') {
        trailing.unshift(current.pop() as T);
      }
      parts.push(current);
      current = trailing;
      count = trailing.reduce((sum, b) => sum + words(b.text), 0);
    }
    current.push(block);
    count += size;
  }
  if (current.length) parts.push(current);
  return parts;
}

/** A paper's headings, in order: they say which part of the work it is. */
function headingsOf(blocks: readonly { type: string; text: string }[]): string[] {
  return blocks
    .filter((b) => b.type === 'heading')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .slice(0, 60);
}

/** Failures a second attempt at the same part can get past. */
const WORTH_ANOTHER_TRY = new Set(['bad_response', 'generation_failed', 'timed_out', 'rate_limited']);

/** Style examples and past decisions are the voice signal; more is better, but not unbounded. */
const MAX_STYLE_EXAMPLES = 40;
/** Of those, how many are kept for notes she wrote herself on papers in Margin. */
const MAX_OWN_NOTES = 20;
const MAX_STYLE_EDITS = 60;
/** Accepts and dismissals are weaker per record, so fewer of them earn their tokens. */
const MAX_STYLE_ACCEPTED = 30;
const MAX_STYLE_DISMISSED = 30;

/**
 * Drafts a round's inline comments.
 *
 * The model returns quotes; this resolves them against the round's own blocks
 * and discards anything that doesn't land exactly. What survives is written as
 * ordinary `Annotation` records through the store, so it persists by the same
 * path as a comment the teacher wrote herself.
 */
/**
 * What she is told when a drafting run fails.
 *
 * Exported because the quota half of it is worth testing on its own: "too many
 * requests" means one thing on her own key and another on a key shared with
 * everyone, and the difference decides what she does next — wait a minute, or
 * find out why the key she just saved is not being used. She hit exactly that
 * and the app could not tell her which.
 *
 * The key is named only where the quota is the subject. A safety block is not
 * about keys, and saying so there would be noise.
 */
export function failureMessage(error: unknown): string {
  const code = error instanceof FunctionError ? error.code : '';
  const base = FAILURE_MESSAGES[code] ?? TRANSPORT_MESSAGES[code] ?? FALLBACK_MESSAGE;

  if (code !== 'rate_limited' && code !== 'daily_cap' && code !== 'token_cap') return base;

  const source = error instanceof FunctionError ? error.keySource : null;
  if (source === 'teacher') return `${base} הריצה רצה על המפתח שלך.`;
  if (source === 'shared') return `${base} הריצה רצה על המפתח המשותף, לא על מפתח משלך.`;

  // The function did not say. Better silent than guessing at which quota.
  return base;
}

@Injectable({ providedIn: 'root' })
export class AnnotationGenerator {
  private readonly store = inject(DataStore);
  private readonly supabase = inject(SupabaseService);

  private readonly _state = signal<GenerationState>(IDLE);
  readonly state = this._state.asReadonly();

  readonly isGenerating = computed(() => this._state().phase === 'generating');
  readonly canGenerate = this.supabase.isConfigured;

  /**
   * Generates a batch for one submission and stores it unconfirmed.
   *
   * The comments exist immediately but the round's `ai_summary_confirmed_at`
   * stays null — the review screen holds them behind the restatement until the
   * teacher has read it once. Confirming is `confirmBatch()`.
   */
  /** The paper the state above is about. */
  private readonly subject = signal<UUID | null>(null);

  /**
   * The state as it concerns one paper: its own run, or nothing.
   *
   * There is one of this service for the whole app, so what the last run said
   * stayed on screen when she moved to the next student: one paper's failure,
   * spinner or "notes left out" count sat under another's name.
   */
  stateFor(submissionId: UUID): GenerationState {
    return this.subject() === submissionId ? this._state() : IDLE;
  }

  async generate(submissionId: UUID): Promise<{ created: number; discarded: number } | null> {
    if (this.isGenerating()) return null;
    this.subject.set(submissionId);

    const submission = this.store.submission(submissionId);
    const round = this.store.roundFor(submissionId);
    const blocks = round?.document_blocks;

    if (!submission || !round || !blocks?.length) {
      return this.fail('אין עדיין מסמך לנתח בעבודה הזו.');
    }
    if (!this.canGenerate) {
      return this.fail('צריך למלא את פרטי Supabase לפני שאפשר לנסח הערות.');
    }

    this._state.set({
      phase: 'generating',
      message: null,
      detail: null,
      discarded: 0,
      scoring: null,
    });

    const request = this.buildRequest(submission, round, blocks);
    if (!request) {
      return this.fail('צריך קורס ועבודה לפני שאפשר לנסח הערות.');
    }

    const parts = splitIntoParts(request.blocks);
    let drafts: DraftAnnotation[] = [];
    let summary = '';
    let scores: DraftScore[] | undefined;

    if (parts.length === 1) {
      try {
        const response = await callFunction<AnnotateResponse>(this.supabase, 'annotate', request);
        drafts = response.annotations ?? [];
        summary = response.summary ?? '';
        scores = response.scores;
      } catch (error) {
        return this.fail(
          failureMessage(error),
          error instanceof FunctionError ? error.detail : String(error),
        );
      }
    } else {
      /**
       * A long paper, one part at a time.
       *
       * The parts carry no rubric: a score is a judgement about the whole
       * paper, and it is asked for once, afterwards, with all of it in view.
       */
      const summaries: string[] = [];
      for (let index = 0; index < parts.length; index++) {
        const part = { index: index + 1, total: parts.length };
        this._state.update((s) => ({ ...s, progress: { part: part.index, total: part.total } }));
        const partRequest: AnnotateRequest = {
          ...request,
          blocks: parts[index],
          scoring: 'comments_only',
          rubric: [],
          previous_scores: [],
          part,
          outline: headingsOf(request.blocks),
          already: drafts.map((d) => d.body),
        };
        try {
          const response = await this.callPart(partRequest);
          drafts = drafts.concat(response.annotations ?? []);
          if (response.summary?.trim()) summaries.push(response.summary.trim());
        } catch (error) {
          // Nothing is written for a paper that was only partly read: half a
          // review with no sign of which half would be worse than none.
          return this.fail(
            `${failureMessage(error)} (חלק ${part.index} מתוך ${part.total} של העבודה)`,
            error instanceof FunctionError ? error.detail : String(error),
          );
        }
      }
      summary = summaries.join(' ');

      if (request.scoring === 'scored') {
        this._state.update((s) => ({ ...s, progress: null }));
        try {
          const response = await this.callPart({ ...request, comments: false });
          scores = response.scores;
        } catch {
          // The comments are all here and are kept. The form says that no
          // scores came back, and she can ask for them again from there.
          scores = undefined;
        }
      }
    }

    const { resolved, rejected } = resolveAnnotations(drafts, blocks);

    /**
     * The rubric scores, when the round carried any.
     *
     * Applied before the comments are written, so a failure here surfaces as a
     * save error rather than as a form that is silently a round behind. Scores
     * she has already settled are left alone inside the store.
     */
    /**
     * Recorded even when it is zero, and especially then. "The model returned
     * nothing" and "the model returned eleven scores and none of them matched
     * your rubric" are different problems with the same appearance on screen.
     */
    const returned = scores?.length ?? 0;
    let kept = 0;
    let unmatched: string[] = [];

    if (scores?.length) {
      const scored = resolveScores(this.store.rubricFor(submission.assignment_id), scores);
      kept = scored.matched.length;
      unmatched = scored.unmatched;

      this.store.applyCriterionScores(
        submission.id,
        round.round_number,
        scored.matched.map((item) => ({
          categoryId: item.category.id,
          points: item.points,
          note: item.note,
          rationale: item.rationale,
        })),
      );
    }

    /**
     * A note on a sentence she has already decided about is not drafted again.
     *
     * Asking for a score after working through the notes reads the paper a
     * second time, and the same sentences come back. Without this, every note
     * she approved, rewrote or removed returned as a new one waiting for her.
     * Only an exact repeat is dropped: the same paragraph and the same words.
     */
    const place = (anchor: { block_id: string; quote: string }) =>
      `${anchor.block_id}\n${anchor.quote}`;
    const settled = new Set(
      this.store
        .annotations()
        .filter((a) => a.round_id === round.id && a.status !== 'pending')
        .map((a) => place(a.anchor)),
    );
    const unsettled = resolved.filter((item) => !settled.has(place(item.anchor)));
    const repeated = resolved.length - unsettled.length;

    this._state.update((s) => ({ ...s, progress: null, checking: true }));
    const dropped = await this.secondLook(request, unsettled);
    const fresh = unsettled.filter((item) => !dropped.has(item));

    const now = new Date().toISOString();
    const annotations: Annotation[] = fresh.map((item, index) => ({
      id: newId(),
      submission_id: submission.id,
      round_id: round.id,
      anchor: item.anchor,
      kind: item.draft.kind,
      body: item.draft.body.trim(),
      // Kept from the start: the learning loop compares this against whatever
      // she edits it into, and there is no second chance to capture it.
      ai_body: item.draft.body.trim(),
      origin: 'ai',
      edited_by_teacher: false,
      status: 'pending',
      confidence: null,
      grading_category_id: null,
      resolved_in_round: null,
      sort_order: index,
      posted_comment_id: null,
      posted_at: null,
      marker_number: null,
      created_at: now,
      updated_at: now,
    }));

    /**
     * A pass that anchored nothing must not touch the round.
     *
     * `replaceDraftedAnnotations` clears the round's undecided drafts and puts
     * the new batch in their place, so calling it with nothing is a plain
     * delete — every comment still waiting for her would go, and nothing would
     * arrive. The screen would come back emptier with no error to explain it,
     * because nothing failed: a delete succeeded.
     */
    if (!annotations.length && !repeated) {
      return this.fail(
        rejected.length
          ? `אף אחת מ־${rejected.length} ההערות שנוסחו לא נקשרה למקום מדויק בטקסט. מה שהיה כאן נשאר.`
          : 'לא נוסחו הערות לעבודה הזו. מה שהיה כאן נשאר.',
      );
    }

    // When everything that came back was a repeat, there is no new batch for
    // her to read: what is on the screen stays exactly as she left it. Said in
    // words, because a run that ends with nothing new and nothing said is a
    // button that did not work.
    const onlyRepeats = !annotations.length && repeated > 0;
    if (annotations.length) {
      this.store.replaceDraftedAnnotations(round.id, annotations);
      this.store.replaceRoundDocument(round.id, {
        ai_summary: summary.trim() || null,
        ai_summary_confirmed_at: null,
      });
    }
    this.store.setSubmissionStatus(submission.id, 'in_review');

    this._state.set({
      phase: 'idle',
      message: onlyRepeats
        ? 'לא נמצא משהו חדש להעיר עליו: כל מה שעלה כבר הוכרע על ידך בעבודה הזו.'
        : null,
      detail: null,
      discarded: rejected.length,
      filtered: dropped.size,
      // Null when the round was never up for scoring, so the screen can tell
      // "not asked" apart from "asked and got nothing back".
      scoring: request.scoring === 'scored' ? { returned, kept, unmatched } : null,
    });
    return { created: annotations.length, discarded: rejected.length };
  }

  /** One request for one part, tried a second time when a second try can help. */
  private async callPart(request: AnnotateRequest): Promise<AnnotateResponse> {
    try {
      return await callFunction<AnnotateResponse>(this.supabase, 'annotate', request);
    } catch (error) {
      const code = error instanceof FunctionError ? error.code : '';
      if (!WORTH_ANOTHER_TRY.has(code)) throw error;
      return await callFunction<AnnotateResponse>(this.supabase, 'annotate', request);
    }
  }

  /** The teacher has read the restatement; the batch becomes hers to work through. */
  confirmBatch(roundId: UUID) {
    this.store.replaceRoundDocument(roundId, {
      ai_summary_confirmed_at: new Date().toISOString(),
    });
  }

  /** She didn't recognise the pass — drop it rather than make her sift it. */
  discardBatch(roundId: UUID) {
    this.store.replaceDraftedAnnotations(roundId, []);
    this.store.replaceRoundDocument(roundId, {
      ai_summary: null,
      ai_summary_confirmed_at: null,
    });
  }

  // -- request assembly -----------------------------------------------------

  private buildRequest(
    submission: Submission,
    round: SubmissionRound,
    blocks: readonly DocumentBlock[],
  ): AnnotateRequest | null {
    const course = this.store.course();
    // The paper's own task, not whichever is first on screen.
    const assignment = this.store.assignmentById(submission.assignment_id) ?? this.store.assignment();
    // Nothing to draft against: the prompt is built out of the course's own
    // rules and the assignment's brief, and inventing either would put words
    // in her mouth that no teacher ever wrote.
    if (!course || !assignment) return null;

    // Decided here rather than in the prompt: whether a round may be scored is
    // her rule about the work, not a judgement about the text.
    const mode = scoringMode(round);

    return {
      allowed_kinds: [...GENERATED_KINDS],
      student_name: this.store.studentName(submission.student_id),
      round_number: round.round_number,
      course_name: course.name,
      tone: course.comment_tone,
      assignment_title: assignment.title,
      assignment_brief: assignment.brief,
      blocks: blocks.map((b) => ({
        id: b.id,
        type: b.type,
        ...(b.level === undefined ? {} : { level: b.level }),
        text: b.text,
      })),
      rules: this.store
        .courseRules()
        .filter((r) => r.active)
        .map((r) => ({ kind: r.kind, body: ruleAsSent(r.body), origin: r.origin })),
      // A reference is a source now, and goes in the other field — sending it
      // in both would put the same authority in the prompt twice, once as
      // background and once as something to defer to.
      materials: this.store
        .courseMaterials()
        .filter((m) => m.active && m.kind !== 'reference')
        .map((m) => ({
          kind: m.kind,
          title: m.title,
          notes: m.notes,
          content: m.content,
        })),
      /**
       * The rubric the model may score, and the two things kept out of it.
       *
       * Criteria she alone judges are *absent* rather than flagged: a model
       * that cannot see 2.2 cannot score 2.2, whereas an instruction not to
       * score it is a request. And when the round is comments-only the list is
       * empty, so there is nothing to score against at all.
       */
      scoring: mode,
      rubric:
        mode === 'scored'
          ? this.store
              .rubricFor(submission.assignment_id)
              .filter((c) => !c.manual_only)
              .map((c) => ({
                key: criterionKey(c),
                name: c.name,
                section: c.section,
                max_points: c.max_points,
              }))
          : [],
      previous_scores:
        mode === 'scored'
          ? this.store
              .criterionScores(submission.id)
              .map((score) => {
                const category = this.store
                  .rubricFor(submission.assignment_id)
                  .find((c) => c.id === score.category_id);
                return category ? { key: criterionKey(category), points: score.points } : null;
              })
              .filter((entry): entry is { key: string; points: number | null } => !!entry)
          : [],
      sources: this.store.sources().map((s) => ({
        title: s.title,
        url: s.external_url,
        // Her own words about what to take from it, and the pasted text when
        // she gave one — both go through verbatim.
        notes: [s.notes, s.content].filter(Boolean).join('\n') || null,
      })),
      style_examples: this.writingToSend().map((e) => ({
        source: e.source,
        student_text: e.student_text,
        teacher_text: e.teacher_text,
      })),
      // Newest first, throughout: her most recent decisions describe her voice
      // best, and the caps below cut the oldest rather than an arbitrary slice.
      style_edits: this.decisions('edited')
        .filter((l) => l.final_text)
        .slice(0, MAX_STYLE_EDITS)
        .map((l) => ({
          ai_text: l.ai_text,
          final_text: l.final_text as string,
          change_note: l.change_note,
          context_excerpt: l.context_excerpt,
        })),
      style_accepted: this.decisions('accepted')
        .slice(0, MAX_STYLE_ACCEPTED)
        .map((l) => ({ ai_text: l.ai_text, context_excerpt: l.context_excerpt })),
      style_dismissed: this.decisions('dismissed')
        .slice(0, MAX_STYLE_DISMISSED)
        .map((l) => ({ ai_text: l.ai_text, context_excerpt: l.context_excerpt })),
    };
  }

  /**
   * Her writing, with room kept for the notes she wrote on this year's papers.
   *
   * It used to be the newest forty of everything. Uploading last year's papers
   * made forty-two examples in one minute, all newer than anything else, and
   * not one of her own notes was sent any more.
   */
  private writingToSend() {
    const all = this.store.herWriting();
    const own = all.filter((w) => w.source === 'own_comment').slice(0, MAX_OWN_NOTES);
    const rest = all.filter((w) => !own.includes(w)).slice(0, MAX_STYLE_EXAMPLES - own.length);
    return [...own, ...rest];
  }

  /**
   * A second reading of the draft against her rules and the part handed in.
   * Whatever goes wrong here, the notes stay: a failed check hides nothing.
   */
  private async secondLook(
    request: AnnotateRequest,
    notes: readonly ResolvedAnnotation[],
  ): Promise<ReadonlySet<ResolvedAnnotation>> {
    const none: ReadonlySet<ResolvedAnnotation> = new Set();
    if (!notes.length) return none;
    const text = new Map(request.blocks.map((b) => [b.id, b.text]));
    try {
      const answer = await callFunction<{ drop?: { id: string }[] }>(this.supabase, 'check-notes', {
        course_name: request.course_name,
        stage: request.assignment_title,
        stage_brief: request.assignment_brief,
        headings: headingsOf(request.blocks),
        rules: request.rules.filter((r) => r.origin === 'teacher').map((r) => r.body),
        removed: request.style_dismissed.map((d) => d.ai_text),
        notes: notes.map((n, i) => ({
          id: String(i),
          kind: n.draft.kind,
          quote: n.anchor.quote,
          paragraph: (text.get(n.anchor.block_id) ?? '').slice(0, 1200),
          body: n.draft.body,
        })),
      });
      const dropped = new Set((answer.drop ?? []).map((d) => notes[Number(d.id)]).filter(Boolean));
      // A check that throws everything out has gone wrong, not found everything wrong.
      return dropped.size === notes.length ? none : dropped;
    } catch {
      return none;
    }
  }

  /** Her decisions of one kind, newest first. */
  private decisions(action: LearningFeedbackLog['action']): LearningFeedbackLog[] {
    return this.store
      .feedbackLogs()
      // Corrections stay in their course: some are strict, others more lenient.
      .filter(
        (l) =>
          l.target_type === 'annotation' &&
          l.action === action &&
          l.course_id === this.store.course()?.id,
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  private fail(message: string, detail: string | null = null): null {
    this._state.set({ phase: 'error', message, detail, discarded: 0, scoring: null });
    return null;
  }
}
