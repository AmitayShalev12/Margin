import { TestBed } from '@angular/core/testing';

import { DataStore } from '../data/data-store';
import { SupabaseService } from '../supabase/supabase';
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
  student: () => STUDENT,
};

describe('a conversation about the open paper', () => {
  const realFetch = globalThis.fetch;
  let sent: { url: string; body: Record<string, unknown> }[];
  let chat: PaperChat;

  beforeEach(() => {
    sent = [];
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ reply: 'חסר דיון במשתנה השני.' }), {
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
