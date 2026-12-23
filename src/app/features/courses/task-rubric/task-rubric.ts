import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { DataStore } from '../../../core/data/data-store';

/**
 * What a stage is checked on: the sections of her one rubric that it covers,
 * each out of what it is worth there.
 *
 * This was a list of a hundred points per stage that she could edit line by
 * line. She turned the idea down — "לא ממש ניתן לתת ציון על כל שלב, כי שלב
 * בנוי על שלב" — and asked for notes and a score on the relevant sections after
 * each part. So the list is now read straight off her rubric and the map of
 * her stages, and there is nothing here to keep in step by hand.
 */
@Component({
  selector: 'app-task-rubric',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="rubric">
      @if (!hasRubric()) {
        <p class="hint">
          עוד לא נטען טופס הערכה לקורס. אחרי שתטעני אותו בלשונית "טופס הערכה", יופיע כאן אילו
          סעיפים ממנו נבדקים בשלב הזה.
        </p>
      } @else if (whole()) {
        <p class="hint">בשלב הזה העבודה נבדקת לפי כל טופס ההערכה, {{ total() }} נקודות.</p>
      } @else {
        <p class="hint">בשלב הזה נבדקים הסעיפים האלה מטופס ההערכה:</p>
        <ul class="lines">
          @for (line of lines(); track line.id) {
            <li class="line">
              <span class="line-name">{{ line.name }}</span>
              <span class="line-points">{{ line.max_points }} נק׳</span>
            </li>
          }
        </ul>
        <p class="hint">
          סעיף שנבדק שוב בשלב מאוחר יותר מקבל את הציון החדש, והציון הקודם נשמר לידו בטופס של התלמידה.
        </p>
      }
    </div>
  `,
  styles: `
    .rubric {
      display: grid;
      gap: var(--s-2);
      padding: var(--s-3);
      border: 1px solid var(--c-line);
      border-radius: var(--r-md);
      background: var(--c-surface);
    }
    .hint {
      margin: 0;
    }
    .lines {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: var(--s-1);
    }
    .line {
      display: flex;
      justify-content: space-between;
      gap: var(--s-3);
      padding-block: var(--s-1);
      border-block-end: 1px solid var(--c-line);
    }
    .line-points {
      flex: 0 0 auto;
      color: var(--c-ink-2);
      unicode-bidi: isolate;
    }
  `,
})
export class TaskRubric {
  private readonly data = inject(DataStore);

  readonly taskId = input.required<string>();

  private readonly rubric = computed(() =>
    this.data.rubricFor(null).filter((c) => c.max_points !== null),
  );

  protected readonly hasRubric = computed(() => this.rubric().length > 0);

  protected readonly lines = computed(() =>
    this.data.rubricFor(this.taskId()).filter((c) => c.max_points !== null),
  );

  /** True when the stage is checked on the whole form: the full paper. */
  protected readonly whole = computed(() => this.lines().length === this.rubric().length);

  protected readonly total = computed(() =>
    this.lines().reduce((sum, c) => sum + (c.max_points ?? 0), 0),
  );
}
