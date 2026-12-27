import { Injectable, inject } from '@angular/core';

import { DataStore } from '../data/data-store';
import { Annotation, AnnotationKind, UUID } from '../models';
import { keepableLesson, ownNoteRule, ruleKindFor } from './told';

/** `personal`: it names the student or repeats her paper, so it may not go out with other papers. */
export type Remembered = 'saved' | 'personal' | 'empty';

/**
 * Notes she wrote herself, kept for the AI's later checks.
 *
 * The choice used to exist only in the moment of writing. She missed it a few
 * times, went back to the notes, and there was nothing there to press. A note
 * is remembered when a rule of the course says the same words, so nothing has
 * to be stored on the note and deleting the rule is enough to forget it.
 */
@Injectable({ providedIn: 'root' })
export class OwnNoteMemory {
  private readonly data = inject(DataStore);

  /** The rule that holds these words, if there is one. */
  ruleFor(submissionId: UUID, said: string) {
    const body = this.wording(submissionId, said);
    return this.data.courseRules().find((rule) => rule.body === body) ?? null;
  }

  remember(submissionId: UUID, kind: AnnotationKind, said: string): Remembered {
    const submission = this.data.submission(submissionId);
    if (!said.trim() || !submission) return 'empty';
    const paper = this.data.roundFor(submissionId)?.document_blocks ?? [];
    const name = this.data.studentName(submission.student_id);
    if (!keepableLesson(said, name, paper.map((b) => b.text))) return 'personal';
    if (this.ruleFor(submissionId, said)) return 'saved';
    return this.data.addCourseRule(ruleKindFor(kind), this.wording(submissionId, said), 'teacher')
      ? 'saved'
      : 'empty';
  }

  forget(note: Pick<Annotation, 'submission_id' | 'body'>) {
    const rule = this.ruleFor(note.submission_id, note.body);
    if (rule) this.data.deleteCourseRule(rule.id);
  }

  /**
   * She reworded a note the AI remembers: it remembers the new words instead.
   * Null when it never remembered the note, so there was nothing to change.
   */
  follow(before: Pick<Annotation, 'submission_id' | 'kind' | 'body'>, said: string) {
    if (before.body === said || !this.ruleFor(before.submission_id, before.body)) return null;
    this.forget(before);
    return this.remember(before.submission_id, before.kind, said);
  }

  private wording(submissionId: UUID, said: string): string {
    const submission = this.data.submission(submissionId);
    const stage = submission ? this.data.assignmentById(submission.assignment_id)?.title : null;
    return ownNoteRule(stage ?? null, said);
  }
}
