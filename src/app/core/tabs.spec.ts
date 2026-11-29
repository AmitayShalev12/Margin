import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Subject } from 'rxjs';

import { DataStore } from './data/data-store';
import { LocalRepository } from './data/local-repository';
import { Repository } from './data/repository';
import { SupabaseService } from './supabase/supabase';
import { MAX_TABS, Tabs, linkOf, tabKey } from './tabs';

/**
 * Open places as tabs, the way a browser keeps pages.
 *
 * What makes it worth having is that switching is one click and nothing is
 * lost: returning to a place re-activates its tab rather than opening a
 * second, and each paper under review is its own tab so two can sit side by
 * side.
 */

class FakeSupabase {
  isConfigured = true;
  teacherId = 'teacher-1';
  functionsUrl = 'https://project.supabase.co/functions/v1';
  client = {
    auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) },
  };
}

function setup() {
  const navigated: string[] = [];
  const router = {
    events: new Subject(),
    navigateByUrl: async (url: string) => void navigated.push(url),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: SupabaseService, useValue: new FakeSupabase() },
      { provide: Repository, useClass: LocalRepository },
      { provide: Router, useValue: router },
    ],
  });
  return { tabs: TestBed.inject(Tabs), store: TestBed.inject(DataStore), navigated };
}

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('which tab a place belongs to', () => {
  it('gives every section one tab, and every paper its own', () => {
    expect(tabKey('/students')).toBe('students');
    expect(tabKey('/students?q=נועה')).toBe('students');
    expect(tabKey('/review/abc')).toBe('review:abc');
    expect(tabKey('/review/abc?comment=1')).toBe('review:abc');
    expect(tabKey('/')).toBe('courses');
    expect(tabKey('/home')).toBe('courses');
  });
});

describe('opening places', () => {
  it('opens a tab for each new place and marks the one on screen', () => {
    const { tabs } = setup();

    tabs.visit('/settings');
    tabs.visit('/students');

    expect(tabs.tabs().map((t) => t.key)).toEqual(['settings', 'students']);
    expect(
      tabs
        .tabs()
        .filter((t) => t.active)
        .map((t) => t.key),
    ).toEqual(['students']);
  });

  /** Returning re-activates; it does not open a second copy. */
  it('re-activates the tab of a place she has been, and remembers where in it', () => {
    const { tabs } = setup();

    tabs.visit('/students');
    tabs.visit('/courses');
    tabs.visit('/students?q=נועה');

    expect(tabs.tabs().map((t) => t.key)).toEqual(['students', 'courses']);
    const students = tabs.tabs().find((t) => t.key === 'students')!;
    expect(students.active).toBe(true);
    expect(students.url).toBe('/students?q=נועה');
  });

  it('keeps two papers under review as two tabs', () => {
    const { tabs } = setup();

    tabs.visit('/review/one');
    tabs.visit('/review/two');

    expect(tabs.tabs().map((t) => t.key)).toEqual(['review:one', 'review:two']);
  });

  it('names a review tab after the student', () => {
    const { tabs, store } = setup();
    store.createCourse('שיטות מחקר', 'תשפ״ז');
    store.createAssignment('עבודה');
    const noa = store.addStudent('נועה כהן')!;
    const paper = store.addUploadedSubmission({
      studentId: noa.id,
      title: null,
      blocks: [{ id: 'b1', index: 0, type: 'paragraph', text: 'פסקה' }],
      text: 'פסקה',
      fileName: 'a.docx',
    })!;

    tabs.visit(`/review/${paper.id}`);

    // Her paper sits under its course, which is what the top row shows.
    expect(tabs.tabs()[0].title).toBe('שיטות מחקר');
    expect(tabs.subTabs().map((t) => t.title)).toEqual(['הקורס', 'נועה כהן: עבודה']);
  });

  it(`holds at most ${MAX_TABS}, dropping the one unused longest`, () => {
    const { tabs } = setup();
    const now = vi.spyOn(Date, 'now');

    for (let i = 0; i < MAX_TABS; i++) {
      now.mockReturnValue(1000 + i);
      tabs.visit(`/review/p${i}`);
    }
    // p0 is used again, so p1 becomes the longest unused.
    now.mockReturnValue(5000);
    tabs.visit('/review/p0');
    now.mockReturnValue(6000);
    tabs.visit('/students');

    const keys = tabs.tabs().map((t) => t.key);
    expect(keys).toHaveLength(MAX_TABS);
    expect(keys).toContain('review:p0');
    expect(keys).not.toContain('review:p1');
    expect(keys).toContain('students');
    now.mockRestore();
  });
});

describe('closing tabs', () => {
  it('moves to the neighbour when the tab on screen closes', () => {
    const { tabs, navigated } = setup();
    tabs.visit('/settings');
    tabs.visit('/students');
    tabs.visit('/courses');
    tabs.visit('/students');

    tabs.close('students');

    expect(tabs.tabs().map((t) => t.key)).toEqual(['settings', 'courses']);
    expect(navigated).toEqual(['/courses']);
  });

  it('closes a background tab without going anywhere', () => {
    const { tabs, navigated } = setup();
    tabs.visit('/settings');
    tabs.visit('/students');

    tabs.close('settings');

    expect(tabs.tabs().map((t) => t.key)).toEqual(['students']);
    expect(navigated).toEqual([]);
  });

  it('goes to her courses when the last tab closes', () => {
    const { tabs, navigated } = setup();
    tabs.visit('/students');

    tabs.close('students');

    expect(navigated).toEqual(['/courses']);
  });
});

describe('remembering them', () => {
  it('brings the tabs back in a new session', () => {
    const first = setup();
    first.tabs.visit('/settings');
    first.tabs.visit('/courses');

    const second = setup();
    expect(second.tabs.tabs().map((t) => t.key)).toEqual(['settings', 'courses']);
  });

  /** Private windows and blocked storage: the strip simply starts empty. */
  it('starts empty, without failing, when storage holds something unreadable', () => {
    localStorage.setItem('margin.tabs', '{not json');
    const { tabs } = setup();
    expect(tabs.tabs()).toEqual([]);
  });
});

describe('tabs saved before the home screen was removed', () => {
  it('drops places that moved inside a course, and keeps the others', () => {
    localStorage.setItem(
      'margin.tabs',
      JSON.stringify([
        { key: 'home', url: '/home', lastUsed: 1 },
        { key: 'submissions', url: '/submissions', lastUsed: 1 },
        { key: 'grading-forms', url: '/grading-forms', lastUsed: 1 },
        { key: 'style', url: '/style', lastUsed: 1 },
        { key: 'students', url: '/students', lastUsed: 2 },
      ]),
    );

    expect(setup().tabs.tabs().map((t) => t.key)).toEqual(['students']);
  });
});

describe('a course is one tab', () => {
  it('whichever part of it she is in', () => {
    expect(tabKey('/courses/c1/students')).toBe('course:c1');
    expect(tabKey('/courses/c1/rules')).toBe('course:c1');
    expect(tabKey('/courses')).toBe('courses');
  });
});

/**
 * Two layers. The top row is the main places; what she opens from inside a
 * course sits in a second row under that course, not beside the settings.
 */
describe('what is open under a course', () => {
  function withPaper() {
    const made = setup();
    const course = made.store.createCourse('סמינריון', 'תשפ״ז')!;
    made.store.createAssignment('עבודה');
    const noa = made.store.addStudent('נועה כהן')!;
    const paper = made.store.addUploadedSubmission({
      studentId: noa.id,
      title: null,
      blocks: [{ id: 'b1', index: 0, type: 'paragraph', text: 'פסקה' }],
      text: 'פסקה',
      fileName: 'a.docx',
    })!;
    return { ...made, course, noa, paper };
  }

  const keys = (list: { key: string }[]) => list.map((t) => t.key);

  it('opens a student under her course, and leaves the top row to the main places', () => {
    const { tabs, course, noa } = withPaper();

    tabs.visit('/settings');
    tabs.visit(`/courses/${course.id}/students`);
    tabs.visit(`/courses/${course.id}/student/${noa.id}`);

    expect(keys(tabs.tabs())).toEqual(['settings', `course:${course.id}`]);
    expect(keys(tabs.subTabs())).toEqual([`course:${course.id}`, `student:${noa.id}`]);
    // The course is lit in the top row while something under it is on screen.
    expect(tabs.tabs().find((t) => t.active)?.key).toBe(`course:${course.id}`);
    expect(tabs.subTabs().find((t) => t.active)?.key).toBe(`student:${noa.id}`);
  });

  it('puts a paper, its message and a group of rules under the same course', () => {
    const { tabs, course, paper } = withPaper();

    tabs.visit(`/review/${paper.id}`);
    tabs.visit(`/communication/${paper.id}`);
    tabs.visit(`/courses/${course.id}/rules/rules-own`);

    expect(keys(tabs.tabs())).toEqual([`course:${course.id}`]);
    expect(tabs.subTabs().map((t) => t.title)).toEqual([
      'הקורס',
      'נועה כהן: עבודה',
      'מייל: נועה כהן',
      'הכללים שלי',
    ]);
  });

  it('shows no second row for a course with nothing open under it', () => {
    const { tabs, course } = withPaper();

    tabs.visit(`/courses/${course.id}/rules`);

    expect(tabs.subTabs()).toEqual([]);
  });

  it('shows no second row on a main place', () => {
    const { tabs, paper } = withPaper();

    tabs.visit(`/review/${paper.id}`);
    tabs.visit('/settings');

    expect(tabs.subTabs()).toEqual([]);
  });

  it('gives the course a place in the top row even when she went straight to a paper', () => {
    const { tabs, course, paper } = withPaper();

    tabs.visit(`/review/${paper.id}`);

    const top = tabs.tabs();
    expect(keys(top)).toEqual([`course:${course.id}`]);
    expect(top[0].url).toBe(`/courses/${course.id}`);
  });

  it('closes back to the neighbour in the row, then to the course', () => {
    const { tabs, course, noa, paper, navigated } = withPaper();
    tabs.visit(`/courses/${course.id}/process`);
    tabs.visit(`/courses/${course.id}/student/${noa.id}`);
    tabs.visit(`/review/${paper.id}`);

    tabs.close(`review:${paper.id}`);
    expect(navigated.at(-1)).toBe(`/courses/${course.id}/student/${noa.id}`);

    tabs.visit(`/courses/${course.id}/student/${noa.id}`);
    tabs.close(`student:${noa.id}`);
    expect(navigated.at(-1)).toBe(`/courses/${course.id}/process`);
  });

  it('closes a course together with everything open under it', () => {
    const { tabs, course, noa, paper, navigated } = withPaper();
    tabs.visit('/settings');
    tabs.visit(`/courses/${course.id}/student/${noa.id}`);
    tabs.visit(`/review/${paper.id}`);

    tabs.close(`course:${course.id}`);

    expect(keys(tabs.tabs())).toEqual(['settings']);
    expect(navigated.at(-1)).toBe('/settings');
  });

  it('cannot close the course from its own second row', () => {
    const { tabs, course, noa } = withPaper();

    tabs.visit(`/courses/${course.id}/student/${noa.id}`);

    expect(tabs.subTabs()[0]).toMatchObject({ title: 'הקורס', closable: false });
  });
});

/** A tab is a link, and a link takes the path and the part after "?" apart. */
describe('a tab whose address carries a question mark', () => {
  it('splits the address, so the link leads where the page was', () => {
    expect(linkOf('/review/abc?comment=n1&from=mail')).toEqual({
      path: '/review/abc',
      query: { comment: 'n1', from: 'mail' },
    });
    expect(linkOf('/courses/c1/students')).toEqual({ path: '/courses/c1/students', query: null });
  });

  it('keeps Hebrew in a search as it was typed', () => {
    expect(linkOf('/students?q=%D7%A0%D7%95%D7%A2%D7%94').query).toEqual({ q: 'נועה' });
  });

  it('gives every tab its path and its query', () => {
    const { tabs } = setup();

    tabs.visit('/students?q=x');

    expect(tabs.tabs()[0]).toMatchObject({ path: '/students', query: { q: 'x' } });
  });
});
