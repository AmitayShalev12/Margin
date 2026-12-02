import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { DataStore } from '../data/data-store';
import { LocalRepository } from '../data/local-repository';
import { Repository } from '../data/repository';
import { Submission } from '../models';
import { SupabaseService } from '../supabase/supabase';
import { SEMINAR_STAGES, detailsOf, mapGap } from './seminar-map';

/**
 * Her course had "משימה 2" … "משימה 6" where her map has sixteen stages. She
 * asked for the map inside the course, tied to the grade form, and to change
 * it herself: the order and the details, with adding and removing.
 */

class SignedIn {
  isConfigured = true;
  teacherId = 'teacher-1';
  functionsUrl = 'https://project.supabase.co/functions/v1';
  user = () => ({ email: 'teacher@mail.example' });
  client = { auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) } };
}

describe('her map in a course that already has stations', () => {
  let store: DataStore;

  const paperOn = (taskId: string, n: number) =>
    store.addSubmission({
      id: `p-${taskId}-${n}`,
      assignment_id: taskId,
      student_id: `s${n}`,
      status: 'submitted',
      current_round: 1,
      title: null,
      created_at: '2026-11-01T10:00:00Z',
      updated_at: '2026-11-01T10:00:00Z',
    } as unknown as Submission);

  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: SupabaseService, useValue: new SignedIn() },
        { provide: Repository, useClass: LocalRepository },
      ],
    });
    store = TestBed.inject(DataStore);
    const course = store.createCourse('סמינריון למידה רגשית', 'תשפ״ו', {
      isSeminar: true,
      asksQuestion: false,
    })!;
    store.selectCourse(course.id);
    for (const n of [2, 3, 4, 5, 6]) store.addTask(`משימה ${n}`, null);
  });

  afterEach(() => localStorage.clear());

  it('sees the whole map as missing from a course named its own way', () => {
    const gap = mapGap(store.tasks());
    expect(gap.missing).toEqual([...SEMINAR_STAGES]);
    expect(gap.extra.map((t) => t.title)).toEqual(['משימה 2', 'משימה 3', 'משימה 4', 'משימה 5', 'משימה 6']);
  });

  it('brings in all sixteen stages, in order, keeping the papers where she said they belong', () => {
    const [two, three, four] = store.tasks();
    paperOn(two.id, 1);
    paperOn(two.id, 2);
    paperOn(three.id, 1);
    paperOn(four.id, 1);

    const added = store.applySeminarMap(
      new Map([
        [two.id, 'שאלת המחקר'],
        [three.id, 'שאלונים'],
      ]),
    );

    const titles = store.tasks().map((t) => t.title);
    // The map first, in its order; the station she left on its own stays after it.
    expect(titles.slice(0, 16)).toEqual([...SEMINAR_STAGES]);
    expect(titles.slice(16)).toEqual(['משימה 4']);
    expect(added).toBe(14);

    // The papers did not move: their station took the stage's name.
    expect(store.tasks()[0].id).toBe(two.id);
    expect(store.submissions().filter((p) => p.assignment_id === two.id)).toHaveLength(2);
    // Empty stations not on the map are gone.
    expect(titles).not.toContain('משימה 5');
    expect(titles).not.toContain('משימה 6');
  });

  it('moves a station earlier and later', () => {
    store.applySeminarMap(new Map());
    const second = store.tasks()[1];

    expect(store.moveTask(second.id, -1)).toBe(true);
    expect(store.tasks()[0].id).toBe(second.id);
    expect(store.moveTask(second.id, -1)).toBe(false);

    expect(store.moveTask(second.id, 1)).toBe(true);
    expect(store.tasks()[1].id).toBe(second.id);
  });

  it('keeps her own details for a station, and an empty list as empty', () => {
    store.applySeminarMap(new Map());
    const method = store.tasks().find((t) => t.title === 'פרק ב׳: שיטת המחקר')!;
    expect(detailsOf(method)).toEqual(['נבדקים', 'כלי המחקר', 'הליך']);

    store.setTaskDetails(method.id, ['נבדקים', 'הליך', 'אתיקה']);
    expect(detailsOf(store.assignmentById(method.id)!)).toEqual(['נבדקים', 'הליך', 'אתיקה']);

    store.setTaskDetails(method.id, []);
    expect(detailsOf(store.assignmentById(method.id)!)).toEqual([]);
  });
});
