import { Injectable, inject, signal } from '@angular/core';

import { DataStore } from '../data/data-store';
import { failureMessage } from './annotation-generator';
import { keepableLesson, ruleAsSent } from '../learning/told';
import { CourseRuleKind, UUID } from '../models';
import { callFunction } from '../supabase/function-call';
import { SupabaseService } from '../supabase/supabase';

/**
 * A conversation with the AI about the paper she has open.
 *
 * She asked for it in the middle of checking: the AI had written very few
 * notes, and she wanted to ask it whether that was all, and what was missing.
 * What is sent is the paper, the notes already on it and the stage; nothing
 * about the student herself is added to it.
 *
 * The conversation itself lives on this screen, for this visit. What she says
 * in it that holds for other papers is kept: it becomes one of her rules for
 * the course, which go with every later check. She asked for exactly that, and
 * each one is shown to her as it is saved, with a way to undo it.
 */

export interface ChatTurn {
  role: 'teacher' | 'model';
  text: string;
  /** What was kept from what she said just before this answer. */
  learned?: { ruleId: UUID; text: string };
}

/** As much of the paper as a marking pass sends; the question is usually about all of it. */
const MAX_BLOCKS = 400;

/** What goes to the function. Exported so a test can see exactly what leaves the browser. */
export interface PaperChatRequest {
  messages: { role: ChatTurn['role']; text: string }[];
  notes: { kind: string; quote: string; body: string }[];
  blocks: { type: string; text: string }[];
  course_name: string;
  assignment_title: string;
  assignment_brief: string | null;
  rules: string[];
}

interface ChatAnswer {
  reply: string;
  lesson?: string | null;
  lesson_kind?: CourseRuleKind | null;
}

@Injectable({ providedIn: 'root' })
export class PaperChat {
  private readonly supabase = inject(SupabaseService);
  private readonly data = inject(DataStore);

  private readonly _threads = signal<ReadonlyMap<UUID, readonly ChatTurn[]>>(new Map());
  private readonly _asking = signal<UUID | null>(null);
  private readonly _error = signal<string | null>(null);

  readonly asking = this._asking.asReadonly();
  readonly error = this._error.asReadonly();
  readonly available = this.supabase.isConfigured;

  thread(submissionId: UUID): readonly ChatTurn[] {
    return this._threads().get(submissionId) ?? [];
  }

  /** The request for a paper, or null when there is nothing to ask about. */
  request(submissionId: UUID, messages: readonly ChatTurn[]): PaperChatRequest | null {
    const paper = this.data.submission(submissionId);
    const round = this.data.roundFor(submissionId);
    const course = this.data.course();
    const task = paper ? this.data.assignmentById(paper.assignment_id) : null;
    const blocks = round?.document_blocks ?? [];
    if (!paper || !round || !course || !task || !blocks.length) return null;

    const notes = this.data
      .annotations()
      .filter((a) => a.round_id === round.id && a.status !== 'dismissed')
      .map((a) => ({ kind: a.kind, quote: a.anchor.quote, body: a.body }));

    return {
      messages: messages.map((m) => ({ role: m.role, text: m.text })),
      notes,
      blocks: blocks.slice(0, MAX_BLOCKS).map((b) => ({ type: b.type, text: b.text })),
      course_name: course.name,
      assignment_title: task.title,
      assignment_brief: task.brief?.trim() || null,
      rules: this.data
        .courseRules()
        .filter((r) => r.active)
        .map((r) => ruleAsSent(r.body)),
    };
  }

  /** Asks, and adds the answer to the thread. False when it could not, with `error` set. */
  async ask(submissionId: UUID, question: string): Promise<boolean> {
    const text = question.trim();
    if (!text || this._asking()) return false;

    const before = this.thread(submissionId);
    const messages: ChatTurn[] = [...before, { role: 'teacher', text }];
    const body = this.request(submissionId, messages);
    if (!body) {
      this._error.set('אין עדיין טקסט של העבודה לשאול עליו.');
      return false;
    }

    this.write(submissionId, messages);
    this._asking.set(submissionId);
    this._error.set(null);
    const courseId = this.data.course()?.id;
    try {
      const answer = await callFunction<ChatAnswer>(this.supabase, 'paper-chat', body);
      // Rules are added to the course on screen: if she has moved to another, this is not its rule.
      const learned =
        courseId === this.data.course()?.id ? this.learn(submissionId, answer, body) : undefined;
      this.write(submissionId, [
        ...messages,
        { role: 'model', text: answer.reply, ...(learned ? { learned } : {}) },
      ]);
      return true;
    } catch (error) {
      this._error.set(failureMessage(error));
      return false;
    } finally {
      this._asking.set(null);
    }
  }

  /** Takes back something that was kept: the rule goes, the conversation stays. */
  forget(submissionId: UUID, ruleId: UUID) {
    this.data.deleteCourseRule(ruleId);
    this.write(
      submissionId,
      this.thread(submissionId).map((t) =>
        t.learned?.ruleId === ruleId ? { role: t.role, text: t.text } : t,
      ),
    );
  }

  private learn(
    submissionId: UUID,
    answer: ChatAnswer,
    sent: PaperChatRequest,
  ): ChatTurn['learned'] {
    const lesson = answer.lesson?.trim();
    if (!lesson || sent.rules.includes(lesson)) return undefined;

    const studentId = this.data.submission(submissionId)?.student_id;
    const student = this.data.students().find((s) => s.id === studentId);
    const paper = this.data.roundFor(submissionId)?.document_blocks ?? [];
    if (!keepableLesson(lesson, student?.full_name ?? '', paper.map((b) => b.text))) return undefined;

    const rule = this.data.addCourseRule(answer.lesson_kind ?? 'other', lesson, 'teacher');
    return rule ? { ruleId: rule.id, text: rule.body } : undefined;
  }

  clear(submissionId: UUID) {
    this.write(submissionId, []);
    this._error.set(null);
  }

  private write(submissionId: UUID, turns: readonly ChatTurn[]) {
    this._threads.update((map) => new Map(map).set(submissionId, turns));
  }
}
