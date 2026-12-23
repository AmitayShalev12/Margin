import { ChangeDetectionStrategy, Component, computed, inject, output, signal } from '@angular/core';

import { DataStore } from '../../../core/data/data-store';
import { LEARNED_GROUP_TITLE, PastPapers } from '../../../core/learning/past-papers';

/**
 * Where she puts last year's graded papers for Margin to learn from.
 *
 * She asked for exactly this: a folder on the site for last year's papers with
 * her comments in them, so the notes it drafts are the ones she would write,
 * at the stage she would write them. Many Word files at once; the stage of
 * each is guessed and shown for her to confirm; one press learns from them.
 * What it learned lands as rules under their own heading, which she can read,
 * change or delete.
 */
@Component({
  selector: 'app-past-papers-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card past" aria-labelledby="past-title">
      <h2 id="past-title" class="sub-title">למידה מהעבודות שבדקת בשנה שעברה</h2>
      <p class="lead">
        מעלים כאן עבודות של שנה שעברה, בקובצי Word עם ההערות שכתבת בהן. מרג'ין לומד מהן על מה את מעירה
        בכל שלב ואיך את מנסחת, ושומר את זה ככללים בקבוצה "{{ learnedTitle }}". את הכללים אפשר לקרוא,
        לשנות ולמחוק.
      </p>

      <label class="btn btn-primary pick" [class.is-busy]="pp.reading()">
        {{ pp.papers().length ? 'הוספת עוד קבצים' : 'בחירת קובצי Word' }}
        <input class="sr-only" type="file" accept=".docx" multiple [disabled]="pp.reading()" (change)="choose($event)" />
      </label>
      @if (pp.reading()) {
        <p class="hint" role="status">קורא את הקבצים…</p>
      }

      @if (pp.papers().length) {
        @if (pp.authors().length > 1) {
          <div class="authors">
            <p class="ask">מי כתבה את ההערות? לסמן את השם שלך (לפעמים גם התלמידה עונה בהערה):</p>
            @for (a of pp.authors(); track a.name) {
              <label class="author">
                <input type="checkbox" [checked]="pp.mine().has(a.name)" (change)="pp.toggleAuthor(a.name)" />
                {{ a.name }} <span class="count">({{ a.count }})</span>
              </label>
            }
          </div>
        }

        <p class="ask">לכל עבודה: באיזה שלב היא הוגשה?</p>
        <ul class="rows">
          @for (p of pp.papers(); track p.key) {
            <li class="row" [class.is-bad]="!!p.error">
              <span class="name" dir="auto">{{ shortName(p.fileName) }}</span>
              @if (p.error) {
                <span class="why">{{ p.error }}</span>
              } @else {
                <span class="count">{{ mineIn(p.key) }} הערות שלך</span>
                <select
                  class="control"
                  [attr.aria-label]="'השלב של ' + p.fileName"
                  [value]="p.stage ?? ''"
                  (change)="pp.setStage(p.key, $any($event.target).value || null)"
                >
                  <option value="">לא ידוע</option>
                  @for (t of stages(); track t) {
                    <option [value]="t">{{ t }}</option>
                  }
                </select>
              }
              <button type="button" class="remove" [attr.aria-label]="'להוריד את ' + p.fileName" (click)="pp.remove(p.key)">✕</button>
            </li>
          }
        </ul>

        <div class="actions">
          <button type="button" class="btn btn-primary" [disabled]="!!pp.learning() || !pp.commentCount()" (click)="learn()">
            ללמוד מ־{{ pp.commentCount() }} ההערות
          </button>
          <button type="button" class="btn btn-plain btn-sm" [disabled]="!!pp.learning()" (click)="pp.clear()">ניקוי</button>
        </div>
        <p class="hint">
          לגוגל נשלחות רק ההערות שלך והמילים שכל הערה מסומנת עליהן, לא העבודות עצמן. הקבצים לא נשמרים באתר.
        </p>
      }

      @if (pp.learning(); as doing) {
        <p class="hint" role="status">{{ doing }}</p>
      }

      @if (pp.summary(); as s) {
        <div class="done" role="status">
          <p>
            {{ s.rules ? 'נלמדו ' + s.rules + ' כללים' : 'לא נוספו כללים חדשים' }}{{
              s.examples ? ', ו־' + s.examples + ' הערות נשמרו כדוגמאות לסגנון שלך' : ''
            }}.
            @if (s.rules) {
              אפשר לראות אותם בקבוצה "{{ learnedTitle }}".
            }
          </p>
          @for (f of s.failed; track f.stage) {
            <p class="why">בשלב "{{ f.stage }}" לא הצלחתי ללמוד: {{ f.reason }}</p>
          }
          <button type="button" class="btn btn-plain btn-sm" (click)="opened.emit()">לכללים שנלמדו</button>
        </div>
      }
    </section>
  `,
  styles: `
    .past {
      display: grid;
      gap: var(--s-3);
      margin-block-end: var(--s-4);
    }
    .lead,
    .ask {
      margin: 0;
      font-size: var(--fs-base);
      color: var(--c-ink);
    }
    .pick {
      justify-self: start;
      cursor: pointer;
    }
    .pick.is-busy {
      opacity: 0.6;
      pointer-events: none;
    }
    .authors {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s-2) var(--s-4);
    }
    .authors .ask {
      flex-basis: 100%;
    }
    .author {
      display: inline-flex;
      align-items: center;
      gap: var(--s-1);
      cursor: pointer;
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
      gap: var(--s-2) var(--s-3);
      padding: var(--s-2) var(--s-3);
      border: 1px solid var(--c-line);
      border-radius: var(--r-md);
      background: var(--c-surface);
    }
    .row.is-bad {
      background: var(--c-surface-sunk);
    }
    .name {
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    .count {
      color: var(--c-ink-3);
      font-size: var(--fs-sm);
    }
    .why {
      color: var(--c-danger);
      font-size: var(--fs-sm);
    }
    .row .control {
      inline-size: auto;
      flex: 0 1 18rem;
      min-inline-size: 11rem;
      margin-inline-start: auto;
    }
    .remove {
      border: 0;
      background: transparent;
      color: var(--c-ink-3);
      font: inherit;
      cursor: pointer;
      padding: var(--s-1);
      border-radius: var(--r-full);
    }
    .remove:hover {
      color: var(--c-danger);
      background: var(--c-surface-sunk);
    }
    .actions {
      display: flex;
      gap: var(--s-2);
      align-items: center;
    }
    .hint {
      margin: 0;
      font-size: var(--fs-sm);
      color: var(--c-ink-3);
    }
    .done {
      display: grid;
      gap: var(--s-2);
      padding: var(--s-3) var(--s-4);
      border-radius: var(--r-md);
      background: var(--c-accent-soft);
    }
    .done p {
      margin: 0;
    }
    .done .btn {
      justify-self: start;
    }
  `,
})
export class PastPapersPanel {
  protected readonly pp = inject(PastPapers);
  private readonly data = inject(DataStore);

  /** She wants to see what was learned. */
  readonly opened = output<void>();

  protected readonly learnedTitle = LEARNED_GROUP_TITLE;
  protected readonly stages = computed(() => this.data.tasks().map((t) => t.title));
  private readonly busy = signal(false);

  /** The name without ".docx", which lands in the middle of a Hebrew name. */
  protected shortName(name: string): string {
    return name.replace(/\.docx$/i, '');
  }

  protected mineIn(key: string): number {
    const mine = this.pp.mine();
    return this.pp.papers().find((p) => p.key === key)?.comments.filter((c) => mine.has(c.author)).length ?? 0;
  }

  protected async choose(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    if (files.length) await this.pp.read(files);
  }

  protected async learn() {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.pp.learn();
    } finally {
      this.busy.set(false);
    }
  }
}
