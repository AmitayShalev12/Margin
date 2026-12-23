import { TestBed } from '@angular/core/testing';

import { DataStore } from '../data/data-store';
import { SupabaseService } from '../supabase/supabase';
import { LEARNED_GROUP_TITLE, PastPapers, keepableRule, nameWordsOf } from './past-papers';

/**
 * Last year's graded papers, read for what she comments on at each stage.
 * Every file here is invented, built as a real Word file with real comments.
 */

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

// -- a minimal ZIP writer, for the fixtures only -----------------------------

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** Stored entries only — compression is the parser's job, not the fixture's. */
function zip(files: Record<string, string>): ArrayBuffer {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(content);
    const sum = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // stored
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out.buffer;
}

// -- the fixtures ------------------------------------------------------------


/** A paper: an opening line, then sentences each with one of her comments. */
function paper(opening: string, notes: { author: string; sentence: string; body: string }[]): ArrayBuffer {
  const comments = notes
    .map((n, i) => `<w:comment w:id="${i}" w:author="${n.author}"><w:p><w:r><w:t>${n.body}</w:t></w:r></w:p></w:comment>`)
    .join('');
  const body = notes
    .map(
      (n, i) =>
        `<w:p><w:commentRangeStart w:id="${i}"/><w:r><w:t>${n.sentence}</w:t></w:r><w:commentRangeEnd w:id="${i}"/></w:p>`,
    )
    .join('');
  return zip({
    '[Content_Types].xml': '<Types/>',
    'word/comments.xml': `<?xml version="1.0"?><w:comments xmlns:w="${W}">${comments}</w:comments>`,
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>${opening}</w:t></w:r></w:p>${body}</w:body></w:document>`,
  });
}

const file = (name: string, bytes: ArrayBuffer) => new File([bytes], name);

const TASKS = [
  { id: 't1', title: 'הצעת המחקר', brief: null },
  { id: 't2', title: 'פרק א׳: כל הרקע התיאורטי', brief: 'משתנה ראשון\nמשתנה שני' },
];

describe('learning from last year\'s papers', () => {
  const realFetch = globalThis.fetch;
  let sent: Record<string, unknown>[];
  let rules: { body: string; kind: string; origin: string; group: string | null; active: boolean }[];
  let groups: { key: string; title: string }[];
  let examples: { quote: string | null; body: string }[];
  let answer: (body: Record<string, unknown>) => unknown;
  let pp: PastPapers;

  beforeEach(() => {
    sent = [];
    rules = [];
    examples = [];
    groups = [{ key: 'own', title: 'הכללים שלי' }];
    answer = () => ({ rules: [] });
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      return new Response(JSON.stringify(answer(body)), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const store = {
      tasks: () => TASKS,
      course: () => ({ id: 'c1', name: 'סמינריון למידה רגשית' }),
      courseRules: () => rules.map((r) => ({ ...r, origin: r.origin })),
      ruleGroups: () => groups,
      addRuleGroup: (title: string) => {
        const g = { key: 'learned', title };
        groups.push(g);
        return g;
      },
      addCourseRule: (kind: string, body: string, origin: string, _scope: string, group: string | null) => {
        const r = { body, kind, origin, group, active: true };
        rules.push(r);
        return r;
      },
      importStyleExamples: (pairs: { quote: string | null; body: string }[]) => {
        examples.push(...pairs);
        return pairs.length;
      },
    };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: DataStore, useValue: store },
        {
          provide: SupabaseService,
          useValue: {
            isConfigured: true,
            functionsUrl: 'https://project.supabase.co/functions/v1',
            client: { auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) } },
          },
        },
      ],
    });
    pp = TestBed.inject(PastPapers);
  });

  afterEach(() => (globalThis.fetch = realFetch));

  const her = 'ליאורה';
  const proposal = () =>
    file(
      'הצעת מחקר - דנה לוי.docx',
      paper('הצעת המחקר', [
        { author: her, sentence: 'המחקר יבדוק את הקשר בין ויסות רגשי להישגים', body: 'מה השערת המחקר?' },
        { author: her, sentence: 'נמצא כי הקשר חזק מאוד', body: 'מקור?' },
        { author: 'דנה לוי', sentence: 'נמצא כי הקשר חזק מאוד', body: 'תיקנתי' },
      ]),
    );
  const theory = () =>
    file(
      'עבודה 7.docx',
      paper('פרק א׳: כל הרקע התיאורטי', [
        { author: her, sentence: 'רגש הוא תגובה אישית לאירועים', body: 'הגדרה של מי? חסר מקור.' },
      ]),
    );

  it('reads her comments and guesses each paper\'s stage from its name or its opening line', async () => {
    await pp.read([proposal(), theory(), file('notes.pdf', new ArrayBuffer(4))]);

    const [a, b, c] = pp.papers();
    expect(a.stage).toBe('הצעת המחקר');
    expect(b.stage).toBe('פרק א׳: כל הרקע התיאורטי');
    expect(c.error).toContain('Word');
    // The one who wrote the most comments is taken to be her, until she says otherwise.
    expect([...pp.mine()]).toEqual([her]);
    expect(pp.commentCount()).toBe(3);
  });

  it('learns stage by stage, sending only her comments, and keeps the rules under their own heading', async () => {
    answer = (body) =>
      body['stage'] === 'הצעת המחקר'
        ? { rules: [{ kind: 'content', body: 'לשאול על השערת המחקר כשהיא חסרה.' }] }
        : { rules: [{ kind: 'sources', body: 'לבקש מקור לכל הגדרה.' }] };
    await pp.read([proposal(), theory()]);
    const summary = await pp.learn();

    expect(sent.map((s) => s['stage'])).toEqual(['הצעת המחקר', 'פרק א׳: כל הרקע התיאורטי']);
    // Her comments only: the student's reply stays out.
    expect((sent[0]['comments'] as { body: string }[]).map((c) => c.body)).toEqual(['מה השערת המחקר?', 'מקור?']);
    expect(sent[1]['stage_brief']).toBe('משתנה ראשון\nמשתנה שני');
    // Nothing of the paper but the words each comment is on.
    expect(JSON.stringify(sent)).not.toContain('הצעת המחקר"},');
    expect(Object.keys(sent[0]).sort()).toEqual(['comments', 'course_name', 'existing', 'papers', 'stage', 'stage_brief']);

    expect(groups.at(-1)?.title).toBe(LEARNED_GROUP_TITLE);
    expect(rules).toEqual([
      { body: 'בשלב "הצעת המחקר": לשאול על השערת המחקר כשהיא חסרה.', kind: 'content', origin: 'teacher', group: 'learned', active: true },
      { body: 'בשלב "פרק א׳: כל הרקע התיאורטי": לבקש מקור לכל הגדרה.', kind: 'sources', origin: 'teacher', group: 'learned', active: true },
    ]);
    expect(examples).toHaveLength(3);
    expect(summary).toEqual({ rules: 2, examples: 3, failed: [] });
  });

  it('keeps no rule that names a student or copies her paper', async () => {
    answer = () => ({
      rules: [
        { kind: 'other', body: 'אצל לוי לבדוק את ההגדרות.' },
        { kind: 'content', body: 'לשים לב: המחקר יבדוק את הקשר בין ויסות רגשי להישגים' },
        { kind: 'content', body: 'לבקש השערת מחקר מפורשת.' },
      ],
    });
    await pp.read([proposal()]);
    await pp.learn();

    expect(rules.map((r) => r.body)).toEqual(['בשלב "הצעת המחקר": לבקש השערת מחקר מפורשת.']);
  });

  it('checks a rule against the names in every file, not only its own stage', async () => {
    answer = (body) => (body['stage'] === null ? { rules: [{ kind: 'other', body: 'אצל לוי לבדוק הכל.' }] } : { rules: [] });
    const unknown = file('עבודה 9.docx', paper('בלי כותרת', [{ author: her, sentence: 'משהו', body: 'מקור?' }]));
    await pp.read([proposal(), unknown]);
    await pp.learn();

    expect(sent.map((s) => s['stage'])).toEqual(['הצעת המחקר', null]);
    expect(rules).toEqual([]);
  });

  it('finds the name in a file name, and not the stage or the usual words', () => {
    expect(nameWordsOf('עבודה סמינריונית ריקי טרבניק.docx', ['שאלונים'])).toEqual(['ריקי', 'טרבניק']);
    expect(nameWordsOf('הצעת מחקר - דנה לוי.docx', ['הצעת המחקר'])).toEqual(['דנה', 'לוי']);
    expect(keepableRule('לבקש מקור', ['דנה'], [['טקסט']])).toBe(true);
    expect(keepableRule('אצל דנה לבקש מקור', ['דנה'], [['טקסט']])).toBe(false);
  });

  it('says which stage failed, and keeps the papers for another try', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'credits_exhausted' }), { status: 429, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    await pp.read([proposal()]);
    const summary = await pp.learn();

    expect(summary.failed.map((f) => f.stage)).toEqual(['הצעת המחקר']);
    expect(pp.papers()).toHaveLength(1);
    expect(rules).toEqual([]);
  });
});
