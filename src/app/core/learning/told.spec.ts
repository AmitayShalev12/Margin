import { TestBed } from '@angular/core/testing';

import { AnnotationGenerator } from '../ai/annotation-generator';
import { AnnotateRequest } from '../ai/contract';
import { DataStore } from '../data/data-store';
import { LocalRepository } from '../data/local-repository';
import { Repository } from '../data/repository';
import { seedId } from '../mock/seed-data';
import { seedStore } from '../mock/seed-store';
import { SupabaseService } from '../supabase/supabase';
import { ruleKindFor, toldRule } from './told';

/**
 * What she says to the AI, and what it is given afterwards.
 *
 * Two things reach the next draft that did not before: her words about a note
 * of its, and a whole message she wrote herself. As with the rest of the
 * learning loop, the assertions that matter are on what the function receives.
 */

const NOA = seedId('sub-noa');

class FakeSupabase {
  isConfigured = true;
  teacherId = 'teacher-1';
  functionsUrl = 'https://project.supabase.co/functions/v1';
  client = {
    auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) },
  };
}

describe('her words about a note, as a rule', () => {
  const said = 'בשלב הזה זה לא רלוונטי כי עוד לא למדנו APA, אבל מהצעת המחקר כן להעיר על זה.';

  it('keeps what she said exactly, with the stage and the note it answers', () => {
    const rule = toldRule({
      stage: 'שאלת המחקר',
      note: 'חסר מקור לטענה הזאת.',
      said,
      kept: false,
    });

    expect(rule).toContain('בשלב "שאלת המחקר"');
    expect(rule).toContain('"חסר מקור לטענה הזאת."');
    expect(rule).toContain(said);
    expect(rule).toContain('הסירה את ההערה');
  });

  it('says so when she left the note in place', () => {
    expect(toldRule({ stage: null, note: 'הערה', said, kept: true })).toContain('השאירה את ההערה');
  });

  it('cuts a very long note short, and never cuts her own words', () => {
    const rule = toldRule({ stage: 'שלב', note: 'א'.repeat(900), said, kept: false });

    expect(rule).toContain('…');
    expect(rule.length).toBeLessThan(900);
    expect(rule).toContain(said);
  });

  it('files praise under "other", which is the only kind with no rule of its own', () => {
    expect(ruleKindFor('praise')).toBe('other');
    expect(ruleKindFor('sources')).toBe('sources');
  });
});

describe('what the next draft is given', () => {
  const realFetch = globalThis.fetch;
  let sent: AnnotateRequest[];
  let store: DataStore;
  let generator: AnnotationGenerator;

  beforeEach(() => {
    localStorage.clear();
    sent = [];
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
      sent.push(JSON.parse(String(init.body)) as AnnotateRequest);
      return new Response(JSON.stringify({ summary: 'סיכום', annotations: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: SupabaseService, useValue: new FakeSupabase() },
        { provide: Repository, useClass: LocalRepository },
      ],
    });
    store = TestBed.inject(DataStore);
    seedStore(store);
    generator = TestBed.inject(AnnotationGenerator);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('sends what she said about a note with the next check, as a rule of hers', async () => {
    const body = toldRule({
      stage: 'שאלת המחקר',
      note: 'חסר מקור.',
      said: 'לא עכשיו, אבל מהצעת המחקר כן.',
      kept: false,
    });
    store.addCourseRule('sources', body, 'teacher');

    await generator.generate(NOA);

    expect(sent[0].rules).toContainEqual({ kind: 'sources', body, origin: 'teacher' });
  });

  it('sends a message she wrote herself as a sample of her writing', async () => {
    const own = 'שלום, קראתי את העבודה בעיון. יש בה התקדמות יפה, ונשארו כמה דברים לחדד.';
    store.recordOwnEmail(NOA, 'העבודה שלך נבדקה', own);

    await generator.generate(NOA);

    expect(sent[0].style_examples).toContainEqual(
      expect.objectContaining({ source: 'own_email', teacher_text: own }),
    );
  });

  it('marks that message as sent, with no drafted text behind it', () => {
    store.recordOwnEmail(NOA, 'נושא', 'המילים שלה');

    const mail = store.studentEmail(NOA);
    expect(mail?.status).toBe('sent');
    expect(mail?.ai_body).toBeNull();
    expect(store.submission(NOA)?.status).toBe('notes_sent');
  });

  it('keeps nothing when she sent the bare notes with no words of her own', () => {
    const before = store.studentEmail(NOA);

    store.recordOwnEmail(NOA, 'נושא', '   ');

    expect(store.studentEmail(NOA)).toEqual(before);
  });
});
