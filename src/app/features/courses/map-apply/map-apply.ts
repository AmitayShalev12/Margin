import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import { DataStore } from '../../../core/data/data-store';
import { SEMINAR_STAGES, mapGap } from '../../../core/tasks/seminar-map';

/**
 * Her map, brought into a course that already has stations.
 *
 * Her course had "משימה 2" … "משימה 6" where her map has sixteen stages, so
 * nothing she drew showed, and no stage's rubric found its station. Loading
 * the map was offered only to an empty course. Here she says which stage
 * each station that already has papers is, and the rest of the map comes in.
 */
@Component({
  selector: 'app-map-apply',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (done(); as added) {
      <section class="card map-apply is-done" role="status">
        <p class="lead">
          השלבים מהתרשים שלך נכנסו לקורס ({{ added }} שלבים נוספו), לפי הסדר.
          אפשר לשנות כל שלב במפה: ללחוץ עליו.
        </p>
        <button type="button" class="btn btn-plain btn-sm" (click)="done.set(null)">סגירה</button>
      </section>
    } @else if (show()) {
      <section class="card map-apply" aria-labelledby="map-apply-title">
        <h2 id="map-apply-title" class="sub-title">התרשים שלך בקורס הזה</h2>
        <p class="lead">
          בתרשים שלך {{ total }} שלבים, מ״שאלת המחקר״ ועד ״הגשת העבודה המלאה״.
          @if (gap().missing.length === total) {
            בקורס הזה עוד אין אף אחד מהם.
          } @else {
            בקורס הזה חסרים {{ gap().missing.length }} מהם.
          }
        </p>

        @if (withPapers().length) {
          <p class="ask">לכל משימה שכבר הוגשו בה עבודות: לאיזה שלב בתרשים היא שייכת?</p>
          <ul class="rows">
            @for (row of withPapers(); track row.id) {
              <li class="row">
                <span class="row-title">{{ row.title }}</span>
                <span class="row-count">{{ row.papers === 1 ? 'עבודה אחת' : row.papers + ' עבודות' }}</span>
                <select
                  class="control"
                  [attr.aria-label]="'השלב של ' + row.title"
                  [value]="choice(row.id)"
                  (change)="choose(row.id, $any($event.target).value)"
                >
                  <option value="">להשאיר בנפרד</option>
                  @for (stage of gap().missing; track stage) {
                    <option [value]="stage" [disabled]="takenByOther(row.id, stage)">{{ stage }}</option>
                  }
                </select>
              </li>
            }
          </ul>
        }

        <div class="actions">
          <button type="button" class="btn btn-primary" (click)="apply()">להכניס את השלבים מהתרשים</button>
        </div>
        <p class="hint">
          עבודות שכבר הוגשו לא נמחקות ולא זזות.
          @if (emptyExtra()) {
            משימות ריקות שאינן בתרשים ({{ emptyExtra() }}) יוסרו.
          }
        </p>
      </section>
    }
  `,
  styles: `
    .map-apply {
      display: grid;
      gap: var(--s-3);
      margin-block: var(--s-3);
      border-color: var(--c-accent-line);
      background: var(--c-accent-soft);
    }
    .map-apply.is-done {
      grid-template-columns: 1fr auto;
      align-items: center;
    }
    .lead,
    .ask {
      margin: 0;
      font-size: var(--fs-base);
      color: var(--c-ink);
    }
    .rows {
      display: grid;
      gap: var(--s-2);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s-3);
      padding: var(--s-2) var(--s-3);
      border-radius: var(--r-md);
      background: var(--c-surface);
    }
    .row-title {
      font-weight: 600;
      min-inline-size: 7rem;
    }
    .row-count {
      color: var(--c-ink-3);
      font-size: var(--fs-sm);
    }
    .row .control {
      inline-size: auto;
      flex: 0 1 20rem;
      min-inline-size: 12rem;
      margin-inline-start: auto;
    }
    .actions {
      display: flex;
      gap: var(--s-2);
    }
    .hint {
      margin: 0;
      font-size: var(--fs-sm);
      color: var(--c-ink-3);
    }
  `,
})
export class MapApply {
  private readonly data = inject(DataStore);

  protected readonly total = SEMINAR_STAGES.length;
  protected readonly done = signal<number | null>(null);
  private readonly choices = signal<ReadonlyMap<string, string>>(new Map());

  protected readonly gap = computed(() => mapGap(this.data.tasks()));

  /** A seminar course that has stations of its own and lacks some of her map. */
  protected readonly show = computed(() => {
    const course = this.data.course();
    if (!course || !this.data.tasks().length || !this.gap().missing.length) return false;
    return !!course.is_seminar || course.name.includes('סמינר');
  });

  private papersOf(taskId: string): number {
    return this.data.submissions().filter((p) => p.assignment_id === taskId).length;
  }

  protected readonly withPapers = computed(() =>
    this.gap()
      .extra.map((t) => ({ id: t.id, title: t.title, papers: this.papersOf(t.id) }))
      .filter((row) => row.papers > 0),
  );

  protected readonly emptyExtra = computed(
    () => this.gap().extra.filter((t) => !this.papersOf(t.id)).length,
  );

  protected choice(taskId: string): string {
    return this.choices().get(taskId) ?? '';
  }

  protected takenByOther(taskId: string, stage: string): boolean {
    return [...this.choices()].some(([id, chosen]) => id !== taskId && chosen === stage);
  }

  protected choose(taskId: string, stage: string) {
    this.choices.update((map) => new Map(map).set(taskId, stage));
  }

  protected apply() {
    const added = this.data.applySeminarMap(this.choices());
    this.choices.set(new Map());
    this.done.set(added);
  }
}
