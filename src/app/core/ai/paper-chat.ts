import { Injectable, inject, signal } from '@angular/core';

import { DataStore } from '../data/data-store';
import { failureMessage } from './annotation-generator';
import { UUID } from '../models';
import { callFunction } from '../supabase/function-call';
import { SupabaseService } from '../supabase/supabase';

/**
 * A conversation with the AI about the paper she has open.
 *
 * She asked for it in the middle of checking: the AI had written very few
 * notes, and she wanted to ask it whether that was all, and what was missing.
 * What is sent is the paper, the notes already on it and the stage; nothing
 * about the student herself. Kept on this screen only, for this visit: a
 * question about a paper is asked while reading it.
 */

export interface ChatTurn {
  role: 'teacher' | 'model';
  text: string;
}

/** As much of the paper as a marking pass sends; the question is usually about all of it. */
const MAX_BLOCKS = 400;

/** What goes to the function. Exported so a test can see exactly what leaves the browser. */
export interface PaperChatRequest {
  messages: ChatTurn[];
  notes: { kind: string; quote: string; body: string }[];
  blocks: { type: string; text: string }[];
  course_name: string;
  assignment_title: string;
  assignment_brief: string | null;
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
    try {
      const answer = await callFunction<{ reply: string }>(this.supabase, 'paper-chat', body);
      this.write(submissionId, [...messages, { role: 'model', text: answer.reply }]);
      return true;
    } catch (error) {
      this._error.set(failureMessage(error));
      return false;
    } finally {
      this._asking.set(null);
    }
  }

  clear(submissionId: UUID) {
    this.write(submissionId, []);
    this._error.set(null);
  }

  private write(submissionId: UUID, turns: readonly ChatTurn[]) {
    this._threads.update((map) => new Map(map).set(submissionId, turns));
  }
}
