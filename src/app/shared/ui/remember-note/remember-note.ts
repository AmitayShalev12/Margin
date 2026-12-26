import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';

import { DataStore } from '../../../core/data/data-store';
import { OwnNoteMemory } from '../../../core/learning/own-note-memory';
import { UUID } from '../../../core/models';

/**
 * On a note she wrote: whether the AI remembers it, and the press that changes it.
 *
 * One press when the words can be kept as they are. When they name the student
 * or repeat her paper, a box opens with them, to say the same thing in general.
 */
@Component({
  selector: 'app-remember-note',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (kept()) {
      <p class="line" role="status">
        ה־AI יזכור את זה בבדיקות הבאות.
        <button type="button" class="btn btn-plain btn-sm" (click)="forget()">שישכח</button>
      </p>
    } @else if (wording() !== null) {
      <label class="why" [attr.for]="'general-' + noteId()">
        יש כאן שם של תלמידה או משפט מהעבודה שלה, ולכן ה־AI לא יכול לזכור את זה ככה. איך לומר את זה
        באופן כללי?
      </label>
      <textarea
        class="control"
        rows="3"
        [id]="'general-' + noteId()"
        [value]="wording()"
        (input)="wording.set($any($event.target).value)"
      ></textarea>
      <div class="line">
        <button type="button" class="btn btn-primary btn-sm" (click)="remember(wording()!)">
          שמירה ל־AI
        </button>
        <button type="button" class="btn btn-plain btn-sm" (click)="wording.set(null)">ביטול</button>
      </div>
    } @else {
      <button type="button" class="btn btn-ghost btn-sm" (click)="remember(note()?.body ?? '')">
        שה־AI יזכור את זה לבדיקות הבאות
      </button>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--s-2);
      justify-items: start;
      margin-block-start: var(--s-2);
    }
    .line {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s-1) var(--s-2);
      margin: 0;
      font-size: var(--fs-sm);
      color: var(--c-ink-2);
    }
    .why {
      font-size: var(--fs-sm);
      line-height: 1.6;
    }
    textarea {
      width: 100%;
      font-size: var(--fs-sm);
      line-height: 1.7;
      resize: vertical;
    }
  `,
})
export class RememberNote {
  private readonly data = inject(DataStore);
  private readonly memory = inject(OwnNoteMemory);

  readonly noteId = input.required<UUID>();

  protected readonly note = computed(() => this.data.annotation(this.noteId()));
  /** Her general wording while the box is open, null while it is closed. */
  protected readonly wording = signal<string | null>(null);
  /** Kept in other words this time, which the note itself cannot show. */
  private readonly reworded = signal<string | null>(null);

  protected readonly kept = computed(() => {
    const note = this.note();
    if (!note) return false;
    const other = this.reworded();
    return [note.body, ...(other ? [other] : [])].some(
      (said) => !!this.memory.ruleFor(note.submission_id, said),
    );
  });

  remember(said: string) {
    const note = this.note();
    if (!note) return;
    const result = this.memory.remember(note.submission_id, note.kind, said);
    if (result === 'personal') this.wording.set(said);
    if (result !== 'saved') return;
    this.reworded.set(said === note.body ? null : said);
    this.wording.set(null);
  }

  protected forget() {
    const note = this.note();
    if (!note) return;
    this.memory.forget(note);
    const other = this.reworded();
    if (other) this.memory.forget({ submission_id: note.submission_id, body: other });
    this.reworded.set(null);
  }
}
