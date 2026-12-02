import { ChangeDetectionStrategy, Component, signal } from '@angular/core';

import { CommonNotes } from '../common-notes/common-notes';
import { CourseTasks } from '../course-tasks/course-tasks';
import { MapApply } from '../map-apply/map-apply';
import { ProcessTable } from '../process-table/process-table';
import { StageChart } from '../stage-chart/stage-chart';

const VIEW_KEY = 'margin.processView';
type View = 'table' | 'chart';

function savedView(): View {
  try {
    // The map first: it is the process as she drew it. The table if she chose it.
    return localStorage.getItem(VIEW_KEY) === 'table' ? 'table' : 'chart';
  } catch {
    return 'chart';
  }
}

/** The process of a course, two ways: a table by student, or a flow by stage. */
@Component({
  selector: 'app-course-process',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonNotes, CourseTasks, MapApply, ProcessTable, StageChart],
  template: `
    <app-map-apply />
    <div class="views" role="group" aria-label="תצוגה">
      <button type="button" class="view" [attr.aria-pressed]="view() === 'chart'" (click)="show('chart')">
        מפת התהליך
      </button>
      <button type="button" class="view" [attr.aria-pressed]="view() === 'table'" (click)="show('table')">
        טבלה
      </button>
    </div>

    @if (view() === 'table') {
      <app-process-table />
    } @else {
      <app-stage-chart />
    }
    <app-common-notes />
    <app-course-tasks />
  `,
  styles: `
    .views {
      display: inline-flex;
      gap: var(--s-1);
      margin-block: var(--s-3);
      padding: var(--s-1);
      border-radius: var(--r-full);
      background: var(--c-surface-sunk);
    }
    .view {
      min-block-size: 2.25rem;
      padding-inline: var(--s-4);
      border: 0;
      border-radius: var(--r-full);
      background: transparent;
      color: var(--c-ink-2);
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      transition: background var(--dur-fast) var(--ease);
    }
    .view[aria-pressed='true'] {
      background: var(--c-surface);
      color: var(--c-accent-strong);
      box-shadow: var(--sh-1);
    }
  `,
})
export class CourseProcess {
  protected readonly view = signal<View>(savedView());

  protected show(view: View) {
    this.view.set(view);
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      // Remembering the choice is a convenience; the switch still works.
    }
  }
}
