import { Injectable, computed, inject, signal } from '@angular/core';

import { failureMessage } from '../ai/annotation-generator';
import { DataStore } from '../data/data-store';
import { taskForContent, taskForFile } from '../drive/file-name';
import { readDocxBlocks } from '../import/docx-blocks';
import { DocxError, ImportedComment, readDocxComments } from '../import/docx-comments';
import { CourseRuleKind } from '../models';
import { callFunction } from '../supabase/function-call';
import { SupabaseService } from '../supabase/supabase';
import { keepableLesson, namesStage } from './told';

/**
 * Learning from last year's papers.
 *
 * She asked for a place on the site to put last year's graded papers, with her
 * comments in them, so that Margin learns what she comments on at each stage
 * and how she says it; and for a page of what it learned. Each Word file is
 * read for her comments and the words each is on; she confirms which stage
 * the paper was; then, stage by stage, her comments are turned into rules of
 * hers, kept under their own heading on the course's rules page, where she
 * can change or delete any of them. Her comments also become examples of her
 * writing. The files themselves are not kept.
 */

/** One graded paper, read. */
export interface PastPaper {
  /** Stable for one reading: the file's name and its place in the list. */
  key: string;
  fileName: string;
  comments: ImportedComment[];
  /** Every paragraph's text: the check that no rule copies a sentence of it. */
  text: string[];
  /** The stage Margin thinks it is; she can change it. Null when it cannot tell. */
  stage: string | null;
  /** Set when the file could not be read, in words she can act on. */
  error: string | null;
}

/** What a learning run did. */
export interface LearnedSummary {
  rules: number;
  examples: number;
  /** Stages whose comments could not be learned from, with why. */
  failed: { stage: string; reason: string }[];
}

/** The heading the learned rules sit under on the rules page. */
export const LEARNED_GROUP_TITLE = 'נלמד מהעבודות שלך';

/** As many comments as one request carries; more go in another. */
const BATCH = 200;

/**
 * Words in a file name that are not a name. What is left once these and the
 * stages' own words are taken out is, as often as not, the student's name.
 */
const FILE_WORDS = new Set([
  'עבודה', 'עבודת', 'עבודות', 'סמינריונית', 'סמינריון', 'סמינר', 'מחקר', 'המחקר', 'הצעת', 'הצעה',
  'טופס', 'פרק', 'גרסה', 'סופית', 'סופי', 'מתוקנת', 'תיקון', 'תיקונים', 'הערות', 'עם', 'של', 'אחרי',
  'לפני', 'בדיקה', 'נבדק', 'נבדקה', 'ציון', 'שלב', 'משימה', 'רקע', 'תאורטי', 'תיאורטי', 'שאלונים',
  'מאמרים', 'דיון', 'מסקנות', 'תוצאות', 'שיטת', 'הקדמה', 'ביבליוגרפיה', 'copy', 'final', 'docx',
]);

const plain = (text: string) =>
  text
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The words of a file's name that could be a person's name. */
export function nameWordsOf(fileName: string, stageTitles: readonly string[]): string[] {
  const stageWords = new Set(stageTitles.flatMap((t) => plain(t).split(' ')));
  return plain(fileName.replace(/\.[A-Za-z0-9]{1,5}$/, ''))
    .split(' ')
    .filter((w) => w.length > 1 && !/^\d+$/.test(w) && !FILE_WORDS.has(w) && !stageWords.has(w));
}

/**
 * Whether a learned rule may be kept. It goes out with other students'
 * papers, so it may not carry a word of a student's name, or a run of words
 * from her paper.
 */
export function keepableRule(rule: string, names: readonly string[], papers: readonly string[][]): boolean {
  const words = new Set(plain(rule).split(' '));
  if (names.some((n) => words.has(n))) return false;
  return papers.every((text) => keepableLesson(rule, '', text));
}

@Injectable({ providedIn: 'root' })
export class PastPapers {
  private readonly data = inject(DataStore);
  private readonly supabase = inject(SupabaseService);

  private readonly _papers = signal<PastPaper[]>([]);
  private readonly _reading = signal(false);
  private readonly _learning = signal<string | null>(null);
  private readonly _summary = signal<LearnedSummary | null>(null);
  /** The authors she said are her. Empty until a file is read. */
  private readonly _mine = signal<ReadonlySet<string>>(new Set());

  readonly papers = this._papers.asReadonly();
  readonly reading = this._reading.asReadonly();
  /** What is being learned now, said for her to read; null when idle. */
  readonly learning = this._learning.asReadonly();
  readonly summary = this._summary.asReadonly();
  readonly mine = this._mine.asReadonly();

  /** Everyone who left a comment, with how many, the most first. */
  readonly authors = computed(() => {
    const count = new Map<string, number>();
    for (const paper of this._papers()) {
      for (const c of paper.comments) count.set(c.author, (count.get(c.author) ?? 0) + 1);
    }
    return [...count].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count);
  });

  /** Her comments in the papers read, by the authors she marked as her. */
  readonly commentCount = computed(() =>
    this._papers().reduce(
      (n, p) => n + p.comments.filter((c) => this._mine().has(c.author)).length,
      0,
    ),
  );

  /** Reads the files she chose. Word only: that is where her comments are kept apart from the text. */
  async read(files: readonly File[]) {
    this._reading.set(true);
    this._summary.set(null);
    const tasks = this.data.tasks();
    const start = this._papers().length;
    try {
      const read: PastPaper[] = [];
      for (const [i, file] of files.entries()) {
        const key = `${start + i}:${file.name}`;
        if (!/\.docx$/i.test(file.name)) {
          read.push({ key, fileName: file.name, comments: [], text: [], stage: null, error: 'רק קובצי Word ‏(‎.docx‎) — ההערות שלך נשמרות בהם.' });
          continue;
        }
        try {
          const bytes = await file.arrayBuffer();
          const [{ comments }, blocks] = await Promise.all([readDocxComments(bytes), readDocxBlocks(bytes)]);
          const text = blocks.map((b) => b.text);
          const stage = (taskForFile(file.name, tasks) ?? taskForContent(text, tasks))?.title ?? null;
          read.push({
            key,
            fileName: file.name,
            comments,
            text,
            stage,
            error: comments.length ? null : 'אין בקובץ הערות של Word.',
          });
        } catch (error) {
          read.push({
            key,
            fileName: file.name,
            comments: [],
            text: [],
            stage: null,
            error: error instanceof DocxError ? error.hebrew : 'לא הצלחתי לקרוא את הקובץ.',
          });
        }
      }
      this._papers.update((list) => [...list, ...read]);
      // Until she says otherwise, the one who wrote the most comments is her.
      if (!this._mine().size && this.authors().length) this._mine.set(new Set([this.authors()[0].name]));
    } finally {
      this._reading.set(false);
    }
  }

  setStage(key: string, stage: string | null) {
    this._papers.update((list) => list.map((p) => (p.key === key ? { ...p, stage } : p)));
  }

  remove(key: string) {
    this._papers.update((list) => list.filter((p) => p.key !== key));
  }

  toggleAuthor(name: string) {
    this._mine.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  clear() {
    this._papers.set([]);
    this._mine.set(new Set());
    this._summary.set(null);
  }

  /**
   * Learns from the papers read: her comments become examples of her writing,
   * and, stage by stage, rules of hers. Returns what was done.
   */
  async learn(): Promise<LearnedSummary> {
    const mine = this._mine();
    const papers = this._papers().filter((p) => !p.error);
    const course = this.data.course();
    const summary: LearnedSummary = { rules: 0, examples: 0, failed: [] };
    if (!course || !papers.length) return summary;

    const stageTitles = this.data.tasks().map((t) => t.title);
    const pairs = papers.flatMap((p) =>
      p.comments.filter((c) => mine.has(c.author)).map((c) => ({ quote: c.quote, body: c.body })),
    );
    summary.examples = this.data.importStyleExamples(pairs);

    const group = this.learnedGroup();
    // Every name in every file: a rule learned from one stage goes out with every paper.
    const names = papers.flatMap((p) => nameWordsOf(p.fileName, stageTitles));
    const texts = papers.map((p) => p.text);
    const byStage = new Map<string | null, PastPaper[]>();
    for (const paper of papers) byStage.set(paper.stage, [...(byStage.get(paper.stage) ?? []), paper]);

    try {
      for (const [stage, group_papers] of byStage) {
        const comments = group_papers.flatMap((p) =>
          p.comments.filter((c) => mine.has(c.author)).map((c) => ({ quote: c.quote, body: c.body })),
        );
        if (!comments.length) continue;
        this._learning.set(stage ? `לומד את ההערות שלך בשלב "${stage}"…` : 'לומד את ההערות שלך…');

        const brief = stage ? (this.data.tasks().find((t) => t.title === stage)?.brief ?? null) : null;

        for (let i = 0; i < comments.length; i += BATCH) {
          try {
            const answer = await callFunction<{ rules: { kind: CourseRuleKind; body: string }[] }>(
              this.supabase,
              'learn-comments',
              {
                course_name: course.name,
                stage,
                stage_brief: brief,
                comments: comments.slice(i, i + BATCH),
                papers: group_papers.length,
                existing: this.data
                  .courseRules()
                  .filter((r) => r.active && r.origin === 'teacher')
                  .map((r) => r.body),
              },
            );
            for (const rule of answer.rules) {
              const body = stage && namesStage(stage) ? `בשלב "${stage}": ${rule.body}` : rule.body;
              if (!keepableRule(rule.body, names, texts)) continue;
              if (this.data.courseRules().some((r) => r.body === body)) continue;
              if (this.data.addCourseRule(rule.kind, body, 'teacher', 'course', group)) summary.rules += 1;
            }
          } catch (error) {
            summary.failed.push({ stage: stage ?? 'בלי שלב', reason: failureMessage(error) });
            break;
          }
        }
      }
    } finally {
      this._learning.set(null);
    }

    this._summary.set(summary);
    if (!summary.failed.length) this._papers.set([]);
    return summary;
  }

  /** The heading the learned rules go under, made the first time. */
  private learnedGroup(): string | null {
    const existing = this.data.ruleGroups().find((g) => g.title === LEARNED_GROUP_TITLE);
    return existing?.key ?? this.data.addRuleGroup(LEARNED_GROUP_TITLE)?.key ?? null;
  }
}
