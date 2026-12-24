import { TestBed } from '@angular/core/testing';

import { AnnotationGenerator } from '../ai/annotation-generator';
import { AnnotateRequest } from '../ai/contract';
import { DataStore } from '../data/data-store';
import { LocalRepository } from '../data/local-repository';
import { Repository } from '../data/repository';
import { seedId } from '../mock/seed-data';
import { seedStore } from '../mock/seed-store';
import { SupabaseService } from '../supabase/supabase';
import { namesStage, ownNoteRule, ruleAsSent, toldRule } from './told';

/**
 * "ולמה אתה לא לומד את ההערה הזו, זו כבר פעם שלישית." Each test here is one
 * of the reasons she had to say the same thing three times.
 */

const NOA = seedId('sub-noa');

describe('a rule in a course whose stations are only numbered', () => {
  it('is not tied to "משימה 5", which says nothing about the stage', () => {
    expect(namesStage('משימה 5')).toBe(false);
    expect(namesStage('מאמר 12')).toBe(false);
    expect(namesStage('הצעת המחקר')).toBe(true);
    expect(toldRule({ stage: 'משימה 5', note: 'הערה', said: 'לא עכשיו', kept: false })).not.toContain('משימה 5');
    expect(ownNoteRule('משימה 5', 'אלה סעיפים ולא פרקים')).toBe('אלה סעיפים ולא פרקים');
    expect(ownNoteRule('הצעת המחקר', 'לבקש השערה')).toBe('בשלב "הצעת המחקר": לבקש השערה');
  });

  it('loses the name when it was saved with it before', () => {
    expect(ruleAsSent('בשלב "משימה 3" הוצעה ההערה: "חסר"')).toBe('הוצעה ההערה: "חסר"');
    expect(ruleAsSent('בשלב "משימה 2": לבקש מקור.')).toBe('לבקש מקור.');
    expect(ruleAsSent('בשלב "הצעת המחקר": לבקש מקור.')).toBe('בשלב "הצעת המחקר": לבקש מקור.');
  });
});

describe('what the AI is given, and what she is shown', () => {
  const realFetch = globalThis.fetch;
  let store: DataStore;
  let generator: AnnotationGenerator;
  let calls: { fn: string; body: any }[];
  let check: (body: any) => Response;
  let quotes: { block_id: string; quote: string }[];

  beforeEach(() => {
    localStorage.clear();
    calls = [];
    check = () => new Response(JSON.stringify({ drop: [] }), { status: 200 });
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const fn = String(url).split('/').pop()!;
      const body = JSON.parse(String(init.body));
      calls.push({ fn, body });
      if (fn === 'check-notes') return check(body);
      return new Response(
        JSON.stringify({
          annotations: quotes
            .filter((q) => body.blocks.some((b: { id: string }) => b.id === q.block_id))
            .map((q, i) => ({ ...q, kind: 'content', body: `הערה ${i + 1}` })),
          summary: 'סיכום',
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: Repository, useClass: LocalRepository },
        {
          provide: SupabaseService,
          useValue: {
            isConfigured: true,
            teacherId: 'teacher-1',
            functionsUrl: 'https://project.supabase.co/functions/v1',
            client: { auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) } },
          },
        },
      ],
    });
    store = TestBed.inject(DataStore);
    seedStore(store);
    generator = TestBed.inject(AnnotationGenerator);
    const round = store.roundFor(NOA)!;
    // Three places nobody has decided about yet.
    quotes = round
      .document_blocks!.filter((b) => b.type === 'paragraph')
      .slice(0, 3)
      .map((b) => ({ block_id: b.id, quote: b.text.split(' ').slice(-4, -1).join(' ') }));
  });

  afterEach(() => (globalThis.fetch = realFetch));

  const drafted = () => {
    const round = store.roundFor(NOA)!;
    return store.annotations().filter((a) => a.round_id === round.id && a.status === 'pending' && a.origin === 'ai');
  };

  it('still sends her own notes after forty comments from last year were uploaded', async () => {
    const round = store.roundFor(NOA)!;
    const block = round.document_blocks!.find((b) => b.type === 'paragraph')!;
    store.addOwnAnnotation({
      submissionId: NOA,
      roundId: round.id,
      anchor: { block_id: block.id, block_index: 0, start: 0, end: 5, quote: block.text.slice(0, 5) },
      kind: 'structure',
      body: 'אלה סעיפים בתוך פרק א ולא פרקים.',
    });
    await new Promise((r) => setTimeout(r, 5));
    store.importStyleExamples(Array.from({ length: 42 }, (_, i) => ({ quote: null, body: `הערה משנה שעברה ${i}` })));

    await generator.generate(NOA);
    const request = calls.find((c) => c.fn === 'annotate')!.body as AnnotateRequest;
    expect(request.style_examples.map((e) => e.teacher_text)).toContain('אלה סעיפים בתוך פרק א ולא פרקים.');
    expect(request.style_examples).toHaveLength(40);
  });

  it('reads the draft again against her rules, and says how many it left out', async () => {
    store.addCourseRule('structure', 'לא להעיר על פרקים שלא הוגשו.', 'teacher');
    check = (body) => new Response(JSON.stringify({ drop: [{ id: body.notes[1].id, because: 'other_stage' }] }), { status: 200 });

    await generator.generate(NOA);
    const asked = calls.find((c) => c.fn === 'check-notes')!.body;
    expect(asked.rules).toContain('לא להעיר על פרקים שלא הוגשו.');
    expect(asked.notes).toHaveLength(3);
    expect(JSON.stringify(asked)).not.toContain(store.studentName(store.submission(NOA)!.student_id));
    expect(drafted().map((a) => a.body)).toEqual(['הערה 1', 'הערה 3']);
    expect(generator.stateFor(NOA).filtered).toBe(1);
  });

  it('keeps every note when the second reading fails, or throws all of them out', async () => {
    check = () => new Response(JSON.stringify({ error: 'timed_out' }), { status: 429 });
    await generator.generate(NOA);
    expect(drafted()).toHaveLength(3);

    check = (body) => new Response(JSON.stringify({ drop: body.notes.map((n: { id: string }) => ({ id: n.id, because: 'generic' })) }), { status: 200 });
    await generator.generate(NOA);
    expect(drafted()).toHaveLength(3);
  });

  it('tells each part of a long paper what was noted before it, and what the whole paper holds', async () => {
    const round = store.roundFor(NOA)!;
    const long = Array.from({ length: 5 }, (_, i) => ({
      id: `long-${i}`,
      index: 100 + i,
      type: 'paragraph' as const,
      text: `פסקה ${i} ${'מילה '.repeat(1200)}`,
    }));
    store.replaceRoundDocument(round.id, { document_blocks: [...round.document_blocks!, ...long] });

    await generator.generate(NOA);
    const parts = calls.filter((c) => c.fn === 'annotate' && c.body.part).map((c) => c.body as AnnotateRequest);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0].already).toEqual([]);
    expect(parts[1].already).toEqual(['הערה 1', 'הערה 2', 'הערה 3']);
    expect(parts[1].outline?.length).toBeGreaterThan(1);
  });
});
