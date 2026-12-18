import { TestBed } from '@angular/core/testing';

import { DataStore } from '../data/data-store';
import { SupabaseService } from '../supabase/supabase';
import { keepableLesson } from '../learning/told';
import { PaperChat } from './paper-chat';

/**
 * She asked to talk to the AI about a paper while checking it. What goes out
 * is the paper, its notes and its stage — and nothing that says who the
 * student is.
 */

const STUDENT = {
  id: 's1',
  full_name: 'רבקה טרבניק',
  email: 'student@mail.example',
  id_number: '012345678',
  address: 'רחוב הדקל 4',
};

const fakeStore = {
  submission: () => ({ id: 'p1', assignment_id: 't1', student_id: STUDENT.id }),
  roundFor: () => ({
    id: 'r1',
    document_blocks: [
      { id: 'b0', index: 0, type: 'paragraph', text: 'פרק א׳ רקע תיאורטי' },
      { id: 'b1', index: 1, type: 'paragraph', text: 'הרגש הוא תגובה אישית.' },
    ],
  }),
  course: () => ({ id: 'c1', name: 'סמינריון למידה רגשית חברתית' }),
  assignmentById: () => ({ id: 't1', title: 'פרק א׳: כל הרקע התיאורטי', brief: 'משתנה ראשון\nמשתנה שני' }),
  annotations: () => [
    { round_id: 'r1', status: 'pending', kind: 'structure', anchor: { quote: 'רקע תיאורטי' }, body: 'כותרת חסרה.' },
    { round_id: 'r1', status: 'dismissed', kind: 'language', anchor: { quote: 'x' }, body: 'נדחתה' },
  ],
  students: () => [STUDENT],
  courseRules: () => rules.filter((r) => r.active),
  addCourseRule: (kind: string, body: string, origin: string) => {
    const rule = { id: `rule-${rules.length + 1}`, kind, body, origin, active: true };
    rules.push(rule);
    return rule;
  },
  deleteCourseRule: (id: string) => {
    rules = rules.filter((r) => r.id !== id);
  },
};

let rules: { id: string; kind: string; body: string; origin: string; active: boolean }[] = [];

describe('a conversation about the open paper', () => {
  const realFetch = globalThis.fetch;
  let sent: { url: string; body: Record<string, unknown> }[];
  let chat: PaperChat;
  let answer: Record<string, unknown>;

  beforeEach(() => {
    sent = [];
    rules = [];
    answer = { reply: 'חסר דיון במשתנה השני.', lesson: null, lesson_kind: null };
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(answer), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: DataStore, useValue: fakeStore },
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
    chat = TestBed.inject(PaperChat);
  });

  afterEach(() => (globalThis.fetch = realFetch));

  it('asks the paper-chat function and keeps the answer in the thread', async () => {
    expect(await chat.ask('p1', 'מה עוד חסר?')).toBe(true);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/paper-chat');
    expect(chat.thread('p1').map((t) => t.role)).toEqual(['teacher', 'model']);
    expect(chat.thread('p1')[1].text).toBe('חסר דיון במשתנה השני.');
  });

  it('sends the paper, its live notes and the stage', async () => {
    await chat.ask('p1', 'זה הכל?');
    const body = sent[0].body;

    expect(body['assignment_title']).toBe('פרק א׳: כל הרקע התיאורטי');
    expect(body['assignment_brief']).toBe('משתנה ראשון\nמשתנה שני');
    expect((body['blocks'] as unknown[]).length).toBe(2);
    // A note she dismissed is not "already said".
    expect(body['notes']).toEqual([{ kind: 'structure', quote: 'רקע תיאורטי', body: 'כותרת חסרה.' }]);
    expect(body['messages']).toEqual([{ role: 'teacher', text: 'זה הכל?' }]);
  });

  it('sends nothing that says who the student is', async () => {
    await chat.ask('p1', 'זה הכל?');
    const text = JSON.stringify(sent[0].body);

    for (const value of [STUDENT.full_name, STUDENT.email, STUDENT.id_number, STUDENT.address, STUDENT.id]) {
      expect(text, value).not.toContain(value);
    }
  });

  it('keeps what she says about checking from now on, as a rule of hers', async () => {
    answer = { reply: 'הבנתי.', lesson: 'לבדוק שלכל טענה יש מקור.', lesson_kind: 'sources' };
    await chat.ask('p1', 'מעכשיו תבדוק שלכל טענה יש מקור');

    expect(rules).toEqual([
      { id: 'rule-1', kind: 'sources', body: 'לבדוק שלכל טענה יש מקור.', origin: 'teacher', active: true },
    ]);
    expect(chat.thread('p1')[1].learned?.text).toBe('לבדוק שלכל טענה יש מקור.');

    // The next question carries the rule, and the same lesson is not kept twice.
    await chat.ask('p1', 'ומה עוד?');
    expect(sent[1].body['rules']).toEqual(['לבדוק שלכל טענה יש מקור.']);
    expect(rules).toHaveLength(1);
  });

  it('keeps nothing from an ordinary question', async () => {
    await chat.ask('p1', 'זה הכל?');
    expect(rules).toEqual([]);
    expect(chat.thread('p1')[1].learned).toBeUndefined();
  });

  it('forgets a rule when she says not to keep it', async () => {
    answer = { reply: 'הבנתי.', lesson: 'לא להעיר על רווחים.', lesson_kind: 'formatting' };
    await chat.ask('p1', 'אל תעיר על רווחים');
    chat.forget('p1', 'rule-1');

    expect(rules).toEqual([]);
    expect(chat.thread('p1')[1]).toEqual({ role: 'model', text: 'הבנתי.' });
  });

  it('never keeps a rule that names the student or copies her paper', async () => {
    answer = { reply: 'הבנתי.', lesson: 'אצל רבקה טרבניק לבדוק מקורות.', lesson_kind: 'sources' };
    await chat.ask('p1', 'תבדוק מקורות');
    expect(rules).toEqual([]);

    const sentence = 'הוויסות הרגשי משפיע על הלמידה של תלמידים צעירים';
    expect(keepableLesson(`לשים לב ל: ${sentence}`, STUDENT.full_name, [sentence])).toBe(false);
    expect(keepableLesson('לשים לב לוויסות הרגשי', STUDENT.full_name, [sentence])).toBe(true);
  });

  it('sends the whole conversation when she asks again', async () => {
    await chat.ask('p1', 'זה הכל?');
    await chat.ask('p1', 'ומה עם הסיכום?');

    expect((sent[1].body['messages'] as { role: string }[]).map((m) => m.role)).toEqual([
      'teacher',
      'model',
      'teacher',
    ]);
  });
});
