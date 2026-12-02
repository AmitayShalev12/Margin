import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { DataStore } from '../../../core/data/data-store';
import { stationDetail, studentsByStage } from '../../../core/progress/stage-of';
import { detailsOf, phasesOf } from '../../../core/tasks/seminar-map';

/**
 * The map of the work process: one box per station, an arrow to the next, and
 * in each box the students who are there now.
 *
 * She sent the map she drew and asked to see it inside the app, to stand on a
 * station, and to add or remove one. So a station is something to press: it
 * opens to who has handed in for it, each name leading to that paper, and who
 * has not yet. Stations are added and removed here as well as in the list
 * below, and both are the same records, so the map, the table and the papers
 * cannot disagree.
 */
@Component({
  selector: 'app-stage-chart',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    <section class="card chart" aria-labelledby="chart-title">
      <h2 id="chart-title" class="sub-title">מפת תהליך העבודה</h2>
      @if (stages().length) {
        <p class="hint">
          כל תלמידה מופיעה בתחנה האחרונה שהגישה. לחיצה על תחנה מראה מי הגישה אותה ומי עוד לא.
        </p>
        <!--
          Under the three parts of the map she drew, when the stations are hers.
          A course with stations of its own gets one part and no heading.
        -->
        @for (phase of phases(); track phase.title ?? $index) {
        @if (phase.title) {
          <div class="phase-head">
            <h3 class="phase-title">{{ phase.title }}</h3>
            @if (phase.note) {
              <span class="phase-note">{{ phase.note }}</span>
            }
          </div>
        }
        <ol class="flow" [class.in-phase]="!!phase.title">
          @for (stage of phase.stations; track stage.taskId ?? 'none') {
            <li
              class="stage"
              [class.is-empty]="!stage.students.length"
              [class.is-start]="!stage.number"
              [class.is-open]="!!stage.taskId && stage.taskId === openId()"
            >
              @if (stage.taskId; as id) {
                <button
                  type="button"
                  class="stage-head stage-press"
                  [attr.aria-expanded]="id === openId()"
                  (click)="open(id)"
                >
                  <span class="stage-number" aria-hidden="true">{{ stage.number }}</span>
                  <span class="stage-title">{{ stage.title }}</span>
                  <span class="stage-count">{{ stage.students.length }}</span>
                </button>
                @if (parts(id); as inside) {
                  @if (inside.length) {
                    <!-- What the station is made of, as her map lists it under the box. -->
                    <ul class="parts" aria-label="מה כלול בתחנה">
                      @for (part of inside; track part) {
                        <li class="part">{{ part }}</li>
                      }
                    </ul>
                  }
                }
              } @else {
                <div class="stage-head">
                  <span class="stage-title">{{ stage.title }}</span>
                  <span class="stage-count">{{ stage.students.length }}</span>
                </div>
              }
              @if (stage.students.length) {
                <ul class="names">
                  @for (student of stage.students; track student.id) {
                    <li>
                      <a class="name" [routerLink]="['/courses', courseId(), 'student', student.id]">
                        {{ student.full_name }}
                      </a>
                    </li>
                  }
                </ul>
              }
            </li>
          }
        </ol>
        }

        @if (detail(); as d) {
          <div class="station" role="region" [attr.aria-label]="'תחנה ' + d.number + ': ' + d.title">
            <div class="station-head">
              <h3 class="station-title">תחנה {{ d.number }}: {{ d.title }}</h3>
              <button type="button" class="btn btn-plain btn-sm" (click)="openId.set(null)">סגירה</button>
            </div>

            <!--
              Her map, hers to change: the name, the place in the order, and
              what the station is made of. She asked for all of it, with
              adding and removing.
            -->
            <div class="station-edit">
              <form class="edit-row" (submit)="$event.preventDefault(); rename(d.taskId)">
                <label class="edit-label" for="station-name">שם התחנה</label>
                <input
                  id="station-name"
                  class="control"
                  type="text"
                  [value]="nameDraft() ?? d.title"
                  (input)="nameDraft.set($any($event.target).value)"
                />
                @if (nameDraft() !== null && nameDraft() !== d.title) {
                  <button type="submit" class="btn btn-primary btn-sm" [disabled]="!nameDraft()?.trim()">
                    שמירת השם
                  </button>
                }
              </form>

              <div class="edit-row">
                <span class="edit-label">המקום בתהליך</span>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  [disabled]="d.number <= 1"
                  (click)="move(d.taskId, -1)"
                >
                  להקדים תחנה אחת
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  [disabled]="d.number >= taskCount()"
                  (click)="move(d.taskId, 1)"
                >
                  לאחר תחנה אחת
                </button>
              </div>

              <div class="edit-details">
                <span class="edit-label">מה כלול בתחנה</span>
                @if (parts(d.taskId); as inside) {
                  @if (inside.length) {
                    <ul class="detail-list">
                      @for (part of inside; track $index) {
                        <li class="detail">
                          <span>{{ part }}</span>
                          <button
                            type="button"
                            class="detail-remove"
                            [attr.aria-label]="'להסיר את ' + part"
                            (click)="removeDetail(d.taskId, $index)"
                          >
                            ✕
                          </button>
                        </li>
                      }
                    </ul>
                  } @else {
                    <p class="hint">עוד לא כתוב מה כלול בתחנה.</p>
                  }
                }
                <form class="edit-row" (submit)="$event.preventDefault(); addDetail(d.taskId)">
                  <input
                    class="control"
                    type="text"
                    placeholder="למשל: כלי המחקר"
                    aria-label="פרט חדש בתחנה"
                    [value]="detailDraft()"
                    (input)="detailDraft.set($any($event.target).value)"
                  />
                  <button type="submit" class="btn btn-ghost btn-sm" [disabled]="!detailDraft().trim()">
                    + הוספה
                  </button>
                </form>
              </div>
            </div>

            <div class="station-lists">
              <div>
                <p class="station-label">הגישו ({{ d.handedIn.length }})</p>
                @if (d.handedIn.length) {
                  <ul class="station-names">
                    @for (row of d.handedIn; track row.student.id) {
                      <li>
                        <a class="name" [routerLink]="['/review', row.paperId]">
                          {{ row.student.full_name }}
                        </a>
                      </li>
                    }
                  </ul>
                } @else {
                  <p class="hint">אף אחת עוד לא הגישה את התחנה הזאת.</p>
                }
              </div>
              <div>
                <p class="station-label">עוד לא הגישו ({{ d.missing.length }})</p>
                @if (d.missing.length) {
                  <ul class="station-names">
                    @for (student of d.missing; track student.id) {
                      <li>
                        <a class="name" [routerLink]="['/courses', courseId(), 'student', student.id]">
                          {{ student.full_name }}
                        </a>
                      </li>
                    }
                  </ul>
                } @else {
                  <p class="hint">כולן הגישו.</p>
                }
              </div>
            </div>

            <div class="station-actions">
              @if (d.handedIn.length) {
                <span class="hint">אי אפשר להסיר תחנה שכבר הוגשו אליה עבודות.</span>
              } @else if (removing()) {
                <span>להסיר את התחנה ״{{ d.title }}״ מהתהליך?</span>
                <button type="button" class="btn btn-primary btn-sm" (click)="remove(d.taskId)">
                  כן, להסיר
                </button>
                <button type="button" class="btn btn-plain btn-sm" (click)="removing.set(false)">
                  ביטול
                </button>
              } @else {
                <button type="button" class="btn btn-plain btn-sm" (click)="removing.set(true)">
                  הסרת התחנה
                </button>
              }
            </div>
          </div>
        }
      } @else {
        <p class="hint">עוד אין תחנות בתהליך. אפשר להוסיף אותן כאן, או את כל הרשימה למטה.</p>
      }

      <div class="add-station">
        @if (adding()) {
          <form class="add-form" (submit)="$event.preventDefault(); add()">
            <input
              class="control"
              type="text"
              placeholder="שם התחנה החדשה"
              aria-label="שם התחנה החדשה"
              [value]="newTitle()"
              (input)="newTitle.set($any($event.target).value)"
            />
            <button type="submit" class="btn btn-primary btn-sm" [disabled]="!newTitle().trim()">
              הוספה
            </button>
            <button type="button" class="btn btn-plain btn-sm" (click)="adding.set(false)">ביטול</button>
          </form>
        } @else {
          <button type="button" class="btn btn-ghost btn-sm" (click)="startAdding()">
            + הוספת תחנה בסוף התהליך
          </button>
          <span class="hint">לשינוי שם, מקום או פרטים: ללחוץ על התחנה. מועדים ומחוון ברשימה שלמטה.</span>
        }
      </div>
    </section>
  `,
  styleUrl: './stage-chart.scss',
})
export class StageChart {
  private readonly data = inject(DataStore);

  protected readonly courseId = computed(() => this.data.course()?.id ?? '');

  /** The station she is standing on. */
  protected readonly openId = signal<string | null>(null);
  protected readonly removing = signal(false);
  protected readonly adding = signal(false);
  protected readonly newTitle = signal('');

  private readonly papers = computed(() => {
    const ids = new Set(this.data.tasks().map((t) => t.id));
    return this.data.submissions().filter((p) => ids.has(p.assignment_id));
  });

  private readonly students = computed(() => {
    const course = this.data.course();
    return course ? this.data.studentsIn(course.id) : [];
  });

  protected readonly stages = computed(() => {
    const tasks = this.data.tasks();
    if (!this.data.course() || !tasks.length) return [];
    return studentsByStage(tasks, this.students(), this.papers());
  });

  /** The same stations, gathered under the parts of her map. */
  protected readonly phases = computed(() => phasesOf(this.stages()));

  protected readonly taskCount = computed(() => this.data.tasks().length);
  protected readonly nameDraft = signal<string | null>(null);
  protected readonly detailDraft = signal('');

  /** What a station is made of: hers when she wrote it, otherwise her map's. */
  protected parts(taskId: string): readonly string[] {
    const task = this.data.tasks().find((t) => t.id === taskId);
    return task ? detailsOf(task) : [];
  }

  protected rename(taskId: string) {
    const name = this.nameDraft()?.trim();
    if (name && this.data.updateTask(taskId, { title: name })) this.nameDraft.set(null);
  }

  protected move(taskId: string, step: -1 | 1) {
    this.data.moveTask(taskId, step);
  }

  protected addDetail(taskId: string) {
    const text = this.detailDraft().trim();
    if (!text) return;
    this.data.setTaskDetails(taskId, [...this.parts(taskId), text]);
    this.detailDraft.set('');
  }

  protected removeDetail(taskId: string, index: number) {
    this.data.setTaskDetails(
      taskId,
      this.parts(taskId).filter((_, i) => i !== index),
    );
  }

  protected readonly detail = computed(() =>
    stationDetail(this.data.tasks(), this.students(), this.papers(), this.openId()),
  );

  protected open(taskId: string) {
    this.openId.update((current) => (current === taskId ? null : taskId));
    this.removing.set(false);
    this.nameDraft.set(null);
    this.detailDraft.set('');
  }

  protected remove(taskId: string) {
    if (this.data.deleteTask(taskId)) this.openId.set(null);
    this.removing.set(false);
  }

  protected startAdding() {
    this.newTitle.set('');
    this.adding.set(true);
  }

  protected add() {
    const title = this.newTitle().trim();
    if (!title) return;
    const made = this.data.addTask(title, null);
    this.adding.set(false);
    // She lands on the station she just made, so it is seen to have arrived.
    if (made) this.openId.set(made.id);
  }
}
