import { Injectable, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { filter } from 'rxjs';

import { IconName } from '../shared/ui/icon/icon';
import { DataStore } from './data/data-store';
import { FEATURE_FLAGS } from './features';

/**
 * Open places, kept as tabs — the way Firefox keeps pages.
 *
 * A usability review asked for switching between parts of the app to be as
 * quick as switching browser tabs. Every place she goes opens a tab, or
 * re-activates the one already open there; each tab remembers exactly where
 * in that place she was.
 *
 * **Two layers.** The top row holds the main places: home, each course, the
 * settings. Whatever she opens from inside a course — a student, a paper, the
 * message about it, a group of rules — opens in a second row under that
 * course, not beside the settings. She asked for this after a working session
 * left one long row in which a student sat next to "הגדרות" with nothing to
 * say which course she came from.
 *
 * Remembered in this browser only: it is a convenience of hers, not a record.
 */

interface StoredTab {
  key: string;
  url: string;
  lastUsed: number;
}

export interface AppTab {
  key: string;
  url: string;
  title: string;
  icon: IconName;
  active: boolean;
  /** False for the course's own entry in its second row: it closes from the top row. */
  closable: boolean;
  /**
   * The address as a link needs it: the path, and what follows the `?` apart.
   *
   * Handed to a link whole, `/review/x?comment=y` is read as one path segment
   * with a question mark in its name, which is no page at all: the tab led to
   * the home screen, or opened a paper the app had never heard of.
   */
  path: string;
  query: Record<string, string> | null;
}

/** An address split the way a link wants it. */
export function linkOf(url: string): { path: string; query: Record<string, string> | null } {
  const [beforeHash] = url.split('#');
  const [path, search] = beforeHash.split('?');
  if (!search) return { path, query: null };
  const query: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(search)) query[key] = value;
  return { path, query };
}

const STORAGE_KEY = 'margin.tabs';
const MOVED_INSIDE_A_COURSE = ['home', 'submissions', 'grading-forms', 'style'];
/** Enough to hold a working afternoon; past it the oldest unused one goes. */
export const MAX_TABS = 12;

const SECTIONS: Record<string, { title: string; icon: IconName }> = {
  students: { title: 'התלמידות שלי', icon: 'users' },
  courses: { title: 'בית', icon: 'home' },
  settings: { title: 'הגדרות', icon: 'more' },
  god: { title: 'מצב ניסוי', icon: 'more' },
  approve: { title: 'אישור ושליחה', icon: 'mail' },
  review: { title: 'בדיקה', icon: 'docs' },
};

/** The parts of the rules screen that are not groups of hers, by their address. */
const RULE_PARTS: Record<string, string> = {
  syllabus: 'הסילבוס',
  models: 'עבודות לדוגמה',
  corrections: 'דוגמאות לתיקונים שלי',
  web: 'כללים מהאינטרנט',
};

const parts = (url: string) => url.split(/[?#]/)[0].split('/').filter(Boolean);

/**
 * Which tab a URL belongs to. Each paper under review is its own tab; every
 * other section has one, so returning to it brings back where she was.
 */
export function tabKey(url: string): string {
  const [first, second, third, fourth] = parts(url);
  if (!first || first === 'home') return 'courses';
  if (first === 'review' && second) return `review:${second}`;
  if (first === 'approve' && second) return `approve:${second}`;
  // The message about one paper is that paper's, not one shared screen.
  if (first === 'communication' && second) return `communication:${second}`;
  // Each student opens in a tab of her own.
  if (first === 'courses' && third === 'student') return `student:${fourth}`;
  // So does each part of the rules, once she opens it.
  if (first === 'courses' && second && third === 'rules' && fourth) {
    return `rules:${second}:${fourth}`;
  }
  // One tab per course; it remembers which part of the course she was in.
  if (first === 'courses' && second && second !== 'current') return `course:${second}`;
  return first;
}

@Injectable({ providedIn: 'root' })
export class Tabs {
  private readonly router = inject(Router);
  private readonly data = inject(DataStore);
  private readonly mailing = inject(FEATURE_FLAGS).mailing;

  private readonly stored = signal<StoredTab[]>(restore());
  private readonly activeKey = signal<string | null>(null);

  /** The tab on screen, and the course it sits under when it has one. */
  private readonly activeTop = computed(() => {
    const key = this.activeKey();
    const tab = this.stored().find((t) => t.key === key);
    return (tab && this.parentOf(tab)) ?? key;
  });

  /**
   * The top row: the main places.
   *
   * A course appears here as soon as anything of it is open, even if she
   * reached a paper straight from the waiting list and never opened the course
   * page itself, so nothing in the second row is ever without its course.
   */
  readonly tabs = computed<AppTab[]>(() => {
    const list = this.stored();
    const top: { key: string; url: string }[] = [];
    for (const tab of list) {
      const parent = this.parentOf(tab);
      const key = parent ?? tab.key;
      if (top.some((t) => t.key === key)) continue;
      const own = list.find((t) => t.key === key);
      top.push({ key, url: own?.url ?? `/courses/${key.slice('course:'.length)}` });
    }
    return top.map((tab) => ({
      ...tab,
      ...linkOf(tab.url),
      active: tab.key === this.activeTop(),
      closable: true,
      ...this.describe(tab.key),
    }));
  });

  /**
   * The second row: what is open under the course on screen.
   *
   * Empty until she opens something from inside the course, so a course with
   * nothing open under it does not grow a row holding only itself.
   */
  readonly subTabs = computed<AppTab[]>(() => {
    const top = this.activeTop();
    if (!top?.startsWith('course:')) return [];
    const children = this.stored().filter((t) => this.parentOf(t) === top);
    if (!children.length) return [];

    const course = this.tabs().find((t) => t.key === top);
    return [
      {
        key: top,
        url: course?.url ?? `/courses/${top.slice('course:'.length)}`,
        ...linkOf(course?.url ?? `/courses/${top.slice('course:'.length)}`),
        title: 'הקורס',
        icon: 'book' as IconName,
        active: this.activeKey() === top,
        closable: false,
      },
      ...children.map((tab) => ({
        key: tab.key,
        url: tab.url,
        ...linkOf(tab.url),
        active: tab.key === this.activeKey(),
        closable: true,
        ...this.describe(tab.key),
      })),
    ];
  });

  constructor() {
    this.router.events
      .pipe(filter((event) => event instanceof NavigationEnd))
      .subscribe((event) => this.visit((event as NavigationEnd).urlAfterRedirects));
  }

  /** Where she just arrived: its tab is updated, or opened. */
  visit(url: string) {
    // The public join form is not a place in her app.
    if (url.startsWith('/join/')) return;
    const key = tabKey(url);
    const now = Date.now();

    this.stored.update((list) => {
      const existing = list.find((t) => t.key === key);
      if (existing) {
        return list.map((t) => (t.key === key ? { ...t, url, lastUsed: now } : t));
      }

      const next = [...list, { key, url, lastUsed: now }];
      if (next.length <= MAX_TABS) return next;

      // Over the cap: the tab she has not touched for longest goes — never
      // the one she is opening, nor the course it sits under.
      const keep = new Set([key, this.parentOf({ key, url })]);
      const oldest = next
        .filter((t) => !keep.has(t.key))
        .reduce((a, b) => (a.lastUsed <= b.lastUsed ? a : b));
      return next.filter((t) => t.key !== oldest.key);
    });

    this.activeKey.set(key);
    this.save();
  }

  /**
   * Closes a tab. Closing the one on screen moves to its neighbour, as a
   * browser does; closing the last one leaves her courses open.
   *
   * A course closes with everything open under it. Something under a course
   * closes back to its neighbour in that row, or to the course itself.
   */
  close(key: string) {
    const list = this.stored();
    const closing = list.find((t) => t.key === key);
    const parent = closing ? this.parentOf(closing) : null;
    const going = new Set(
      list.filter((t) => t.key === key || this.parentOf(t) === key).map((t) => t.key),
    );
    if (!going.size) return;

    const wasOnScreen = going.has(this.activeKey() ?? '');
    const tops = this.tabs();
    const siblings = parent ? list.filter((t) => this.parentOf(t) === parent) : [];

    this.stored.set(list.filter((t) => !going.has(t.key)));
    this.save();
    if (!wasOnScreen) return;

    if (parent) {
      const index = siblings.findIndex((t) => t.key === key);
      const neighbour = siblings[index + 1] ?? siblings[index - 1];
      const course = tops.find((t) => t.key === parent);
      void this.router.navigateByUrl(neighbour?.url ?? course?.url ?? '/courses');
      return;
    }

    const index = tops.findIndex((t) => t.key === key);
    const neighbour = tops[index + 1] ?? tops[index - 1];
    void this.router.navigateByUrl(neighbour ? neighbour.url : '/courses');
  }

  /**
   * The course a tab sits under, or null for a main place.
   *
   * Read from the address where the address names the course, and from the
   * paper's own stage where it does not. A paper whose records have not loaded
   * yet has no course to name, and stays in the top row until they do.
   */
  private parentOf(tab: { key: string; url: string }): string | null {
    const [, second] = parts(tab.url);
    if (tab.key.startsWith('student:') || tab.key.startsWith('rules:')) {
      return second ? `course:${second}` : null;
    }

    const paper = tab.key.startsWith('review:')
      ? tab.key.slice('review:'.length)
      : tab.key.startsWith('approve:')
        ? tab.key.slice('approve:'.length)
        : tab.key.startsWith('communication:')
          ? tab.key.slice('communication:'.length)
          : null;
    if (!paper) return null;

    const submission = this.data.submission(paper);
    const course = submission && this.data.assignmentById(submission.assignment_id)?.course_id;
    return course ? `course:${course}` : null;
  }

  private describe(key: string): { title: string; icon: IconName } {
    if (key.startsWith('review:')) {
      const submission = this.data.submission(key.slice('review:'.length));
      const name = submission ? this.data.studentName(submission.student_id) : '';
      // With the stage, so her paper is told apart from her own page beside it.
      const stage = submission && this.data.assignmentById(submission.assignment_id)?.title;
      return { title: name ? (stage ? `${name}: ${stage}` : name) : 'בדיקה', icon: 'docs' };
    }
    if (key.startsWith('student:')) {
      return { title: this.data.studentName(key.slice('student:'.length)) || 'תלמידה', icon: 'user' };
    }
    if (key.startsWith('rules:')) {
      const part = key.split(':')[2] ?? '';
      const group = this.data.ruleGroups().find((g) => `rules-${g.key}` === part);
      return { title: group?.title ?? RULE_PARTS[part] ?? 'כללים', icon: 'docs' };
    }
    if (key.startsWith('course:')) {
      const course = this.data.courses().find((c) => c.id === key.slice('course:'.length));
      return { title: course?.name ?? 'קורס', icon: 'book' };
    }
    if (key.startsWith('approve:')) {
      const submission = this.data.submission(key.slice('approve:'.length));
      const name = submission ? this.data.studentName(submission.student_id) : '';
      return { title: name ? `אישור: ${name}` : 'אישור ושליחה', icon: 'mail' };
    }
    if (key.startsWith('communication')) {
      const submission = this.data.submission(key.slice('communication:'.length));
      const name = submission ? this.data.studentName(submission.student_id) : '';
      const what = this.mailing ? 'מייל' : 'הערות במסמך';
      return { title: name ? `${what}: ${name}` : what, icon: this.mailing ? 'mail' : 'docs' };
    }
    return SECTIONS[key] ?? { title: 'דף', icon: 'docs' };
  }

  private save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.stored()));
    } catch {
      // Private windows and blocked storage: tabs simply start fresh next time.
    }
  }
}

function restore(): StoredTab[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (t): t is StoredTab =>
          !!t &&
          typeof t.key === 'string' &&
          typeof t.url === 'string' &&
          typeof t.lastUsed === 'number' &&
          // Places that moved inside a course, saved before they did.
          !MOVED_INSIDE_A_COURSE.includes(t.key),
      )
      .slice(0, MAX_TABS);
  } catch {
    return [];
  }
}
