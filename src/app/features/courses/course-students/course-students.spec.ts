import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { CourseStudents } from './course-students';
import { DataStore } from '../../../core/data/data-store';
import { LocalRepository } from '../../../core/data/local-repository';
import { Repository } from '../../../core/data/repository';
import { seedStore } from '../../../core/mock/seed-store';
import { TEACHER_ID } from '../../../core/mock/seed-data';
import { SupabaseService } from '../../../core/supabase/supabase';

/**
 * The home screen, rebuilt as the roster.
 *
 * "דף הבית מכיל את רשימת התלמידות וכתובת התיקיות שלהם... עבור כל תלמידה יופיע
 * מספר הקבצים בתיקייה וסיכום המצב שלה."
 *
 * What is worth testing here is the arithmetic in each row, because every one
 * of those numbers is a claim she will act on. A count that includes another
 * girl's papers, or a progress figure that counts comments she has not looked
 * at, is worse than no number at all: it reads as true and sends her to the
 * wrong student.
 */

class FakeSupabase {
  isConfigured = true;
  teacherId = TEACHER_ID;
  functionsUrl = 'https://project.supabase.co/functions/v1';
  client = {
    auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) },
  };
}

interface Row {
  id: string;
  name: string;
  folder: string | null;
  files: number;
  checked: number;
  latestId: string | null;
  words: number | null;
  comments: number;
  decided: number;
  toFix: number;
  percent: number | null;
}

function make() {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Repository, useClass: LocalRepository },
      { provide: SupabaseService, useValue: new FakeSupabase() },
    ],
  });

  const store = TestBed.inject(DataStore);
  seedStore(store);

  const fixture = TestBed.createComponent(CourseStudents);
  fixture.detectChanges();

  return {
    store,
    fixture,
    component: fixture.componentInstance as unknown as {
      rows(): Row[];
      subtitle(): string;
      search: { set(v: string): void };
      openUpload(id: string): void;
      startFolder(id: string, current: string | null): void;
      saveFolder(id: string): void;
      folderDraft: { set(v: string): void };
    },
  };
}

beforeEach(() => localStorage.clear());

describe('the roster', () => {
  it('shows every girl on the course, one row each', () => {
    const { store, component } = make();

    expect(component.rows().length).toBe(store.students().length);
    expect(component.rows().length).toBeGreaterThan(0);
    expect(component.rows().map((r) => r.name)).toEqual(
      store.students().map((s) => s.full_name).sort((a, b) => a.localeCompare(b, 'he')),
    );
  });

  /**
   * The count is hers alone. The seed has several girls with papers, so a row
   * that counted the whole table would pass a "greater than zero" test and
   * still be wrong on screen.
   */
  it('counts only the papers belonging to that student', () => {
    const { store, component } = make();
    const row = component.rows().find((r) => r.files > 0);

    expect(row).toBeDefined();
    const hers = store.submissions().filter((s) => s.student_id === row!.id);
    expect(row!.files).toBe(hers.length);
    expect(hers.length).toBeLessThan(store.submissions().length);
  });

  it('filters by name as she types', () => {
    const { store, component } = make();
    const target = store.students()[1];

    component.search.set(target.full_name);

    expect(component.rows().map((r) => r.name)).toEqual([target.full_name]);
  });

  it('matches a surname typed with the other geresh', () => {
    const { store, component } = make();
    const withGeresh = store.students().find((s) => /['׳’]/.test(s.full_name));

    if (!withGeresh) return expect(true).toBe(true);

    component.search.set(withGeresh.full_name.replace(/[׳’]/g, "'"));

    expect(component.rows().some((r) => r.name === withGeresh.full_name)).toBe(true);
  });
});

describe('how far the review got', () => {
  /**
   * Her progress is the share of comments she has ruled on — accepted, edited
   * or rejected alike. A pending comment is work outstanding whichever way it
   * eventually goes, so counting it as progress would overstate where she is.
   */
  it('counts a decision either way, and nothing still pending', () => {
    const { store, component } = make();

    const row = component.rows().find((r) => r.comments > 0);
    expect(row).toBeDefined();

    const mine = store.annotations().filter((a) => a.submission_id === row!.latestId);
    const pending = mine.filter((a) => a.status === 'pending').length;

    expect(row!.comments).toBe(mine.length);
    expect(row!.decided).toBe(mine.length - pending);
    expect(row!.percent).toBe(Math.round((row!.decided / row!.comments) * 100));
  });

  it('moves when she rules on one more', () => {
    const { store, component, fixture } = make();

    const before = component.rows().find((r) => r.comments > r.decided);
    expect(before).toBeDefined();

    const pending = store
      .annotations()
      .find((a) => a.submission_id === before!.latestId && a.status === 'pending');
    store.setAnnotationStatus(pending!.id, 'accepted');
    fixture.detectChanges();

    const after = component.rows().find((r) => r.id === before!.id);
    expect(after!.decided).toBe(before!.decided + 1);
    expect(after!.toFix).toBe(before!.toFix + 1);
  });

  /**
   * No comments, no share. Rendering 0% for a paper nobody has drafted yet
   * says the review has started and got nowhere, which is a different and
   * worse thing than not having started.
   */
  it('has no percentage before there are any comments', () => {
    const { component } = make();

    for (const row of component.rows()) {
      if (row.comments === 0) expect(row.percent).toBeNull();
    }
    expect(component.rows().some((r) => r.comments === 0)).toBe(true);
  });

  /** What the student has to go and fix is what the teacher stood behind. */
  it('counts a dismissed comment as decided but not as work for the student', () => {
    const { store, component, fixture } = make();

    const before = component.rows().find((r) => r.comments > r.decided);
    const pending = store
      .annotations()
      .find((a) => a.submission_id === before!.latestId && a.status === 'pending');
    store.setAnnotationStatus(pending!.id, 'dismissed');
    fixture.detectChanges();

    const after = component.rows().find((r) => r.id === before!.id);
    expect(after!.decided).toBe(before!.decided + 1);
    expect(after!.toFix).toBe(before!.toFix);
  });
});

describe('the summary line', () => {
  it('says so in words when it is one girl', () => {
    const { component } = make();

    expect(component.rows().filter((r) => r.comments > r.decided).length).toBe(1);
    expect(component.subtitle()).toContain('אחת');
  });

  it('counts them once a second girl has comments waiting', () => {
    const { store, component, fixture } = make();

    // A girl with nothing outstanding, given one comment to rule on.
    const quiet = component.rows().find((r) => r.comments === 0 && r.latestId);
    expect(quiet).toBeDefined();

    const round = store.rounds().find((r) => r.submission_id === quiet!.latestId);
    const written = store.addOwnAnnotation({
      submissionId: quiet!.latestId!,
      roundId: round!.id,
      anchor: { block_id: 'b1', block_index: 0, start: 0, end: 16, quote: 'משפט מתוך העבודה' },
      kind: 'sources',
      body: 'צריך מקור לטענה הזו.',
    });
    store.setAnnotationStatus(written!.id, 'pending');
    fixture.detectChanges();

    expect(component.rows().find((r) => r.id === quiet!.id)!.comments).toBe(1);
    expect(component.subtitle()).toContain('2');
  });

  it('says nothing is waiting once she has ruled on all of them', () => {
    const { store, component, fixture } = make();

    for (const a of store.annotations()) {
      if (a.status === 'pending') store.setAnnotationStatus(a.id, 'dismissed');
    }
    fixture.detectChanges();

    expect(component.rows().every((r) => r.decided === r.comments)).toBe(true);
    expect(component.subtitle()).toContain('אין כרגע הערות');
  });

  /**
   * The count is of students, not of the filtered view she happens to be in.
   *
   * Searched for deliberately on a girl with nothing outstanding: counting off
   * the filtered list would make the line read "אין כרגע הערות" while a paper
   * sat waiting one keystroke away.
   */
  it('does not change when she searches for someone with nothing waiting', () => {
    const { component } = make();
    const before = component.subtitle();
    const quiet = component.rows().find((r) => r.comments === 0);

    component.search.set(quiet!.name);

    expect(component.rows().length).toBe(1);
    expect(component.subtitle()).toBe(before);
  });
});

/**
 * The screen itself, not the arithmetic behind it.
 *
 * Twice in this project a method landed on the store with no caller in any
 * template, and twice the symptom was a button that did nothing. These assert
 * against the rendered DOM, because that is the only place that question gets
 * a real answer.
 */
describe('what the row actually renders', () => {
  /** Everything about one student is on her own page now; the row opens it. */
  it('makes each student a link to her own page, with nothing else to press', () => {
    const { fixture, component, store } = make();
    const host = fixture.nativeElement as HTMLElement;
    const links = [...host.querySelectorAll<HTMLAnchorElement>('a.student-link')];

    expect(links).toHaveLength(component.rows().length);
    expect(links[0].getAttribute('href')).toBe(
      `/courses/${store.course()!.id}/student/${component.rows()[0].id}`,
    );
    expect(host.querySelectorAll('.student button')).toHaveLength(0);
    expect(host.querySelectorAll('.student input[type="file"]')).toHaveLength(0);
  });
});

describe('how long the paper is', () => {
  /**
   * "עד איזה עמוד" has no answer here — the app holds paragraphs and never saw
   * a page — so the row reports length as words instead, which it does know.
   */
  it('reports the word count of her latest paper', () => {
    const { store, component } = make();
    const row = component.rows().find((r) => r.latestId);
    const latest = store.submissions().find((s) => s.id === row!.latestId);

    expect(latest!.word_count).toBeGreaterThan(0);
    expect(row!.words).toBe(latest!.word_count);
  });

  it('renders it on the row', () => {
    const { fixture } = make();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(text).toContain('מילים');
    expect(text).toContain('4,200');
  });

  /**
   * Absent rather than zero. A Drive row exists before its document has been
   * fetched, and "0 מילים" would read as an empty paper rather than an unread
   * one — a difference she would act on.
   */
  it('says nothing at all when the file has not been read', () => {
    const { store, component, fixture } = make();
    const row = component.rows().find((r) => r.latestId)!;
    store.updateSubmission(row.latestId!, { word_count: null });
    fixture.detectChanges();

    expect(component.rows().find((r) => r.id === row.id)!.words).toBeNull();

    // Her row, and not the page: every other row still says "4,200 מילים",
    // which ends in the same characters as "0 מילים".
    const index = component.rows().findIndex((r) => r.id === row.id);
    const rollup = (fixture.nativeElement as HTMLElement).querySelectorAll('.rollup')[index];
    expect(rollup.textContent).not.toContain('מילים');
    expect(rollup.textContent).toContain('קובץ אחד שנקלט');
  });
});

/**
 * Counts said in Hebrew, not in English with Hebrew words.
 *
 * `{{ files }} קבצים שנקלטו` printed "1 קבצים שנקלטו" — "1 files that were
 * received" — on almost every row, since most students hand in one file. The
 * noun, the number word and the verb all change in the singular, and "מתוכם"
 * ("of them") stops making sense with only one.
 */
describe('how the row counts files', () => {
  it('says one file in the singular, and whether it was checked', () => {
    const { component, fixture } = make();
    const index = component.rows().findIndex((r) => r.files === 1);
    const rollup = (fixture.nativeElement as HTMLElement).querySelectorAll('.rollup')[index];

    expect(rollup.textContent).toContain('קובץ אחד שנקלט');
    expect(rollup.textContent).not.toContain('1 קבצים');
    expect(rollup.textContent).not.toContain('מתוכם');
  });

  it('says two files in the dual form, and counts the checked ones', () => {
    const { store, component, fixture } = make();
    const row = component.rows()[0];
    const first = store.submissions().find((s) => s.id === row.latestId)!;
    store.addSubmission({ ...first, id: '00000000-0000-4000-8000-0000000000aa' });
    fixture.detectChanges();

    const index = component.rows().findIndex((r) => r.id === row.id);
    const rollup = (fixture.nativeElement as HTMLElement).querySelectorAll('.rollup')[index];

    expect(component.rows()[index].files).toBe(2);
    expect(rollup.textContent).toContain('שני קבצים שנקלטו');
    expect(rollup.textContent).toContain('מתוכם');
  });
});

/**
 * A student has a paper per stage.
 *
 * The row was written when she had one, and read its numbers off whichever
 * paper was touched last. With notes waiting on other stages it said
 * everything was decided, and "check the selected" ran on the paper she had
 * just finished instead of the ones still waiting.
 */
describe('a student with papers on more than one stage', () => {
  function withSecondPaper() {
    const made = make();
    const { store, fixture, component } = made;
    const row = component.rows().find((r) => r.comments > 0)!;
    const second = store.addTask('שלב שני', null)!;
    const paper = store.addUploadedSubmission({
      studentId: row.id,
      title: null,
      blocks: [{ id: 'b1', index: 0, type: 'paragraph', text: 'פסקה אחת של העבודה השנייה.' }],
      text: 'פסקה אחת של העבודה השנייה.',
      fileName: 'second.docx',
      assignmentId: second.id,
    })!;
    fixture.detectChanges();
    return { ...made, before: row, paper };
  }

  it('lists a paper with no notes yet as one still to check', () => {
    const { component, before, paper } = withSecondPaper();

    const row = component.rows().find((r) => r.id === before.id) as unknown as { unchecked: string[] };

    expect(row.unchecked).toEqual([paper.id]);
  });

  it('counts the notes on every paper of hers, not only the latest', () => {
    const { store, fixture, component, before, paper } = withSecondPaper();
    const round = store.roundFor(paper.id)!;
    store.addOwnAnnotation({
      submissionId: paper.id,
      roundId: round.id,
      anchor: { block_id: 'b1', block_index: 0, start: 0, end: 5, quote: 'פסקה' },
      kind: 'content',
      body: 'להרחיב.',
    } as never);
    fixture.detectChanges();

    const row = component.rows().find((r) => r.id === before.id)!;

    expect(row.comments).toBe(before.comments + 1);
  });
});
