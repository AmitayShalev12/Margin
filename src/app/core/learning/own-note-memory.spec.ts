import { TestBed } from '@angular/core/testing';

import { RememberNote } from '../../shared/ui/remember-note/remember-note';
import { DataStore } from '../data/data-store';
import { LocalRepository } from '../data/local-repository';
import { Repository } from '../data/repository';
import { seedId } from '../mock/seed-data';
import { seedStore } from '../mock/seed-store';
import { OwnNoteMemory } from './own-note-memory';

/**
 * "ניסיתי לחזור בהערות האחרות לאופציות האלה, ולא הצלחתי שהוא ילמד מהם."
 */

const NOA = seedId('sub-noa');

describe('a note she already wrote, and the AI remembering it', () => {
  let store: DataStore;
  let memory: OwnNoteMemory;

  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{ provide: Repository, useClass: LocalRepository }],
    });
    store = TestBed.inject(DataStore);
    seedStore(store);
    memory = TestBed.inject(OwnNoteMemory);
  });

  const write = (body: string) => {
    const round = store.roundFor(NOA)!;
    const block = round.document_blocks!.find((b) => b.type === 'paragraph')!;
    return store.addOwnAnnotation({
      submissionId: NOA,
      roundId: round.id,
      anchor: { block_id: block.id, block_index: 0, start: 0, end: 5, quote: block.text.slice(0, 5) },
      kind: 'structure',
      body,
    })!;
  };

  const show = (id: string) => {
    const fixture = TestBed.createComponent(RememberNote);
    fixture.componentRef.setInput('noteId', id);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const press = (label: string) => {
      const button = [...host.querySelectorAll('button')].find((b) => b.textContent!.includes(label))!;
      button.click();
      fixture.detectChanges();
    };
    return { fixture, host, press };
  };

  it('is one press on the note, once, and can be taken back', () => {
    const note = write('אלה סעיפים בתוך הפרק ולא פרקים.');
    const before = store.courseRules().length;
    const { host, press } = show(note.id);

    press('שה־AI יזכור');
    expect(host.textContent).toContain('ה־AI יזכור את זה בבדיקות הבאות');
    expect(store.courseRules().map((r) => r.body).join()).toContain('אלה סעיפים בתוך הפרק ולא פרקים.');

    memory.remember(NOA, note.kind, note.body);
    expect(store.courseRules()).toHaveLength(before + 1);

    press('שישכח');
    expect(store.courseRules()).toHaveLength(before);
    expect(host.textContent).toContain('שה־AI יזכור');
  });

  it('asks for general words when the note names the student, and never keeps the name', () => {
    const name = store.studentName(store.submission(NOA)!.student_id);
    const note = write(`${name} צריכה להוסיף מקור.`);
    const before = store.courseRules().length;
    const { fixture, host, press } = show(note.id);

    press('שה־AI יזכור');
    expect(store.courseRules()).toHaveLength(before);
    const box = host.querySelector('textarea')!;
    expect(box.value).toContain(name);

    box.value = 'צריך להוסיף מקור לכל טענה.';
    box.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    press('שמירה ל־AI');

    expect(host.textContent).toContain('ה־AI יזכור את זה בבדיקות הבאות');
    expect(store.courseRules()).toHaveLength(before + 1);
    expect(store.courseRules().some((r) => r.body.includes(name))).toBe(false);
  });

  it('follows her when she rewords the note, and stays out of it when it was never remembered', () => {
    const note = write('חסר מקור.');
    const before = store.courseRules().length;
    expect(memory.follow(note, 'חסר מקור לטענה.')).toBeNull();
    expect(store.courseRules()).toHaveLength(before);

    memory.remember(NOA, note.kind, note.body);
    expect(memory.follow(note, 'חסר מקור לטענה.')).toBe('saved');
    expect(store.courseRules()).toHaveLength(before + 1);
    expect(memory.ruleFor(NOA, 'חסר מקור לטענה.')).toBeTruthy();
    expect(memory.ruleFor(NOA, 'חסר מקור.')).toBeNull();
  });
});
