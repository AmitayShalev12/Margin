import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { PaperChat } from '../../core/ai/paper-chat';
import { BidiText } from '../../shared/ui/bidi-text/bidi-text';

/**
 * Talking to the AI about the paper on screen, beside it.
 *
 * Floats over the page so she can keep reading and scrolling the paper while
 * she asks. The questions she is likely to ask first are offered as buttons:
 * she asked, in her own words, "is that all you have to say? what is missing?"
 */
@Component({
  selector: 'app-paper-chat-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BidiText],
  template: `
    <section class="chat" role="dialog" aria-labelledby="chat-title">
      <header class="chat-head">
        <h2 id="chat-title" class="chat-title">שיחה עם ה־AI על העבודה</h2>
        <button type="button" class="btn btn-plain btn-sm" (click)="closed.emit()">סגירה</button>
      </header>

      <div class="chat-body" #body>
        @if (!turns().length) {
          <p class="chat-lead">
            אפשר לשאול כל דבר על העבודה הזו. ה־AI רואה את העבודה ואת ההערות שכבר עליה.
            אם תגידי לו איך לבדוק מעכשיו, הוא יזכור את זה לבדיקות הבאות בקורס.
          </p>
          <div class="starters">
            @for (q of starters; track q) {
              <button type="button" class="starter" [disabled]="busy()" (click)="send(q)">{{ q }}</button>
            }
          </div>
        }
        @for (turn of turns(); track $index) {
          <div class="turn" [class.is-hers]="turn.role === 'teacher'">
            <span class="who">{{ turn.role === 'teacher' ? 'את' : 'AI' }}</span>
            <p class="text"><app-bidi-text [value]="turn.text" /></p>
            @if (turn.learned; as kept) {
              <div class="learned" role="status">
                <p class="learned-text"><strong>נשמר לבדיקות הבאות:</strong>&ngsp;<app-bidi-text [value]="kept.text" /></p>
                <button type="button" class="btn btn-plain btn-sm" (click)="chat.forget(submissionId(), kept.ruleId)">
                  לא לשמור
                </button>
              </div>
            }
          </div>
        }
        @if (busy()) {
          <p class="thinking" role="status">קורא את העבודה ועונה…</p>
        }
        @if (chat.error(); as message) {
          <p class="chat-error" role="alert">{{ message }}</p>
        }
      </div>

      <form class="chat-form" (submit)="$event.preventDefault(); send(draft())">
        <textarea
          class="control chat-input"
          rows="2"
          placeholder="למשל: מה עוד חסר בפרק הזה?"
          aria-label="השאלה שלך"
          [value]="draft()"
          (input)="draft.set($any($event.target).value)"
          (keydown.enter)="onEnter($any($event))"
        ></textarea>
        <div class="chat-actions">
          <button type="submit" class="btn btn-primary btn-sm" [disabled]="busy() || !draft().trim()">
            שליחה
          </button>
          @if (turns().length) {
            <button type="button" class="btn btn-plain btn-sm" [disabled]="busy()" (click)="chat.clear(submissionId())">
              שיחה חדשה
            </button>
          }
        </div>
      </form>
    </section>
  `,
  styles: `
    .chat {
      position: fixed;
      z-index: 28;
      inset-inline-end: var(--s-5);
      inset-block-end: calc(2 * 12px + 2.75rem + var(--s-3) + var(--bottom-nav-h) + var(--safe-bottom));
      inline-size: min(26rem, calc(100% - 2 * var(--s-4)));
      max-block-size: min(70vh, 40rem);
      display: flex;
      flex-direction: column;
      border: 1px solid var(--c-accent-line);
      border-radius: var(--r-lg);
      background: var(--c-surface);
      box-shadow: var(--sh-3);
    }
    .chat-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--s-2);
      padding: var(--s-3) var(--s-4);
      border-block-end: 1px solid var(--c-line);
    }
    .chat-title {
      margin: 0;
      font-size: var(--fs-md);
      font-weight: 700;
    }
    .chat-body {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: var(--s-3);
      padding: var(--s-4);
    }
    .chat-lead {
      margin: 0;
      color: var(--c-ink-2);
      font-size: var(--fs-base);
    }
    .starters {
      display: flex;
      flex-direction: column;
      gap: var(--s-2);
    }
    .starter {
      padding: var(--s-2) var(--s-3);
      border: 1px solid var(--c-accent-line);
      border-radius: var(--r-md);
      background: var(--c-accent-soft);
      color: var(--c-accent-strong);
      font: inherit;
      text-align: start;
      cursor: pointer;
    }
    .starter:disabled {
      opacity: 0.6;
      cursor: default;
    }
    .turn {
      display: grid;
      gap: var(--s-1);
      padding: var(--s-2) var(--s-3);
      border-radius: var(--r-md);
      background: var(--c-surface-sunk);
    }
    .turn.is-hers {
      background: var(--c-accent-soft);
    }
    .who {
      font-size: var(--fs-xs);
      font-weight: 700;
      color: var(--c-ink-3);
    }
    .text {
      margin: 0;
      font-size: var(--fs-base);
      line-height: 1.7;
      white-space: pre-line;
    }
    .learned {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--s-2);
      margin-block-start: var(--s-1);
      padding: var(--s-2) var(--s-3);
      border: 1px solid var(--c-accent-line);
      border-radius: var(--r-md);
      background: var(--c-surface);
    }
    .learned-text {
      margin: 0;
      font-size: var(--fs-sm);
      line-height: 1.6;
    }
    .learned .btn {
      flex: 0 0 auto;
    }
    .thinking {
      margin: 0;
      color: var(--c-ink-3);
    }
    .chat-error {
      margin: 0;
      color: var(--c-danger);
      font-size: var(--fs-sm);
    }
    .chat-form {
      display: grid;
      gap: var(--s-2);
      padding: var(--s-3) var(--s-4);
      border-block-start: 1px solid var(--c-line);
    }
    .chat-input {
      resize: vertical;
      min-block-size: 3.5rem;
    }
    .chat-actions {
      display: flex;
      gap: var(--s-2);
    }
  `,
})
export class PaperChatPanel {
  protected readonly chat = inject(PaperChat);

  readonly submissionId = input.required<string>();
  readonly closed = output<void>();

  protected readonly draft = signal('');
  protected readonly starters = [
    'זה כל מה שיש לך להגיד על העבודה?',
    'מה עוד חסר בעבודה הזו?',
  ];

  protected readonly turns = computed(() => this.chat.thread(this.submissionId()));
  protected readonly busy = computed(() => this.chat.asking() === this.submissionId());

  private readonly body = viewChild<ElementRef<HTMLElement>>('body');

  /** The newest answer in view, without her having to scroll the panel. */
  private readonly toEnd = effect(() => {
    this.turns();
    this.busy();
    const el = this.body()?.nativeElement;
    if (el) queueMicrotask(() => (el.scrollTop = el.scrollHeight));
  });

  protected async send(text: string) {
    if (!text.trim()) return;
    this.draft.set('');
    await this.chat.ask(this.submissionId(), text);
  }

  /** Enter sends; Shift+Enter is a new line. */
  protected onEnter(event: KeyboardEvent) {
    if (event.shiftKey) return;
    event.preventDefault();
    void this.send(this.draft());
  }
}
