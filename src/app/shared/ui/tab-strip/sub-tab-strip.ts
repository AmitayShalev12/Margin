import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { Tabs } from '../../../core/tabs';
import { Icon } from '../icon/icon';

/**
 * What is open under the course on screen: the second row of tabs.
 *
 * A student, a paper, the message about it, a group of rules. It starts with
 * the course itself, so the way back is always the first thing in the row, and
 * it is not there at all until she has opened something from inside a course.
 *
 * Drawn quieter than the row above: smaller, on the page's own surface, with
 * a line under the one on screen rather than a lifted sheet, so the two rows
 * read as a place and what is open inside it, not as two rows of equals.
 */
@Component({
  selector: 'app-sub-tab-strip',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon],
  template: `
    @if (open().length) {
      <nav class="strip" aria-label="פתוח בקורס הזה">
        @for (tab of open(); track tab.key) {
          <div class="tab" [class.is-active]="tab.active">
            <a
              class="tab-link"
              [routerLink]="tab.path"
              [queryParams]="tab.query"
              [attr.aria-current]="tab.active ? 'page' : null"
              [title]="tab.title"
            >
              <app-icon [name]="tab.icon" [size]="15" />
              <span class="tab-title">{{ tab.title }}</span>
            </a>
            @if (tab.closable) {
              <button
                type="button"
                class="tab-close"
                [attr.aria-label]="'סגירת הכרטיסייה ' + tab.title"
                (click)="tabs.close(tab.key)"
              >
                <app-icon name="close" [size]="13" />
              </button>
            }
          </div>
        }
      </nav>
    }
  `,
  styles: `
    :host {
      display: block;
    }

    .strip {
      display: flex;
      align-items: stretch;
      gap: var(--s-1);
      padding: 0 var(--s-4);
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: thin;
      background: var(--c-paper);
      box-shadow: inset 0 -1px 0 var(--c-line);
    }

    .tab {
      display: flex;
      align-items: center;
      flex: 0 1 11rem;
      min-width: 5.5rem;
      border-block-end: 2px solid transparent;
      color: var(--c-ink-2);

      &:hover {
        color: var(--c-ink);
        background: var(--c-surface-sunk);
      }
    }

    .tab.is-active {
      border-block-end-color: var(--c-accent);
      color: var(--c-accent-strong);
    }

    .tab-link {
      display: flex;
      align-items: center;
      gap: var(--s-2);
      flex: 1;
      min-width: 0;
      min-height: 2.5rem;
      padding-inline: var(--s-2) var(--s-1);
      color: inherit;
      text-decoration: none;
      font-size: var(--fs-sm);
      font-weight: 500;
    }

    .tab.is-active .tab-link {
      font-weight: 600;
    }

    .tab-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tab-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 1.75rem;
      height: 1.75rem;
      margin-inline-end: var(--s-1);
      border: 0;
      border-radius: var(--r-sm);
      background: none;
      color: inherit;
      cursor: pointer;

      &:hover {
        background: var(--c-line);
        color: var(--c-ink);
      }
    }
  `,
})
export class SubTabStrip {
  protected readonly tabs = inject(Tabs);

  protected readonly open = this.tabs.subTabs;
}
