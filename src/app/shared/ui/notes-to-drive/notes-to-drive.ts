import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import { WordCopy } from '../../../core/export/word-copy';
import { GoogleDriveAuth } from '../../../core/drive/google-auth';
import { DataStore } from '../../../core/data/data-store';

/**
 * Puts the teacher's notes on the paper itself, in the student's Drive folder.
 *
 * On the review screen, where she finishes, and on the message screen. One
 * press saves a copy with the notes on their sentences; the name on them is
 * filled in from her Google account.
 */
@Component({
  selector: 'app-notes-to-drive',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <p class="note">
      מרג'ין שומר בתיקייה של התלמידה בדרייב עותק של העבודה, עם ההערות שאישרת על המשפטים עצמם ובשם שלך.
      העבודה המקורית לא משתנה.
    </p>
    <form class="row" (submit)="$event.preventDefault(); save()">
      <label class="author">
        השם שיופיע על ההערות
        <input
          class="control"
          type="text"
          [value]="author()"
          (input)="author.set($any($event.target).value)"
        />
      </label>
      <button type="submit" class="btn btn-primary" [disabled]="!ready()">
        {{ word.busy() ? 'שומרת…' : saveLabel() }}
      </button>
      <button type="button" class="btn btn-plain btn-sm" [disabled]="!ready()" (click)="download()">
        הורדה למחשב במקום
      </button>
    </form>
    @if (!count()) {
      <p class="note">עוד לא אישרת הערות בעבודה הזו.</p>
    }
    @if (told() && word.message(); as said) {
      <p class="said" role="status">
        {{ said }}
        @if (link(); as href) {
          <a [href]="href" target="_blank" rel="noopener">פתיחת העותק בדרייב</a>
        }
      </p>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--s-3);
    }
    .note {
      margin: 0;
      font-size: var(--fs-sm);
      color: var(--c-ink-2);
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: var(--s-3);
    }
    .author {
      display: grid;
      gap: var(--s-1);
      font-size: var(--fs-sm);
      color: var(--c-ink-2);
    }
    .author .control {
      inline-size: 13rem;
    }
    .said {
      margin: 0;
      padding: var(--s-2) var(--s-3);
      border-radius: var(--r-md);
      background: var(--c-accent-soft);
      overflow-wrap: anywhere;
    }
    .said a {
      font-weight: 600;
      color: var(--c-accent-strong);
    }
  `,
})
export class NotesToDrive {
  protected readonly word = inject(WordCopy);
  private readonly auth = inject(GoogleDriveAuth);
  private readonly data = inject(DataStore);

  readonly submissionId = input.required<string>();

  protected readonly author = signal(this.word.author());
  /** The paper the last answer is about, so it is not shown beside another one. */
  private readonly asked = signal<string | null>(null);
  protected readonly told = computed(() => this.asked() === this.submissionId());

  protected readonly count = computed(() => {
    // Read so the number follows her decisions as she makes them.
    this.data.annotations();
    return this.word.notes(this.submissionId()).length;
  });

  protected readonly saveLabel = computed(() =>
    this.count() === 1 ? 'שמירה בדרייב עם ההערה' : `שמירה בדרייב עם ${this.count()} הערות`,
  );
  protected readonly ready = computed(
    () => !this.word.busy() && this.count() > 0 && !!this.author().trim(),
  );
  protected readonly link = computed(() => {
    const saved = this.word.saved();
    return saved?.paperId === this.submissionId() ? saved.link : null;
  });

  /** Her name as Google has it, so there is nothing to type the first time. */
  private readonly named = effect(() => {
    if (!this.auth.isConnected() || untracked(this.author)) return;
    void this.word.suggestAuthor().then((name) => {
      if (name && !this.author()) this.author.set(name);
    });
  });

  protected save() {
    this.asked.set(this.submissionId());
    void this.word.saveToDrive(this.submissionId(), this.author());
  }

  protected download() {
    this.asked.set(this.submissionId());
    void this.word.download(this.submissionId(), this.author());
  }
}
