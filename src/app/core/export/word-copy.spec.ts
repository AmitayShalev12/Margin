import { TestBed } from '@angular/core/testing';

import { DataStore } from '../data/data-store';
import { DriveApi } from '../drive/drive-api';
import { WordCopy } from './word-copy';

/** Which of her notes go into the student's Word file, and which papers get the button. */
describe('her notes into a copy of a Word paper', () => {
  const note = (id: string, status: string, block: number, round = 'r2') => ({
    id,
    status,
    round_id: round,
    body: `הערה ${id}`,
    anchor: { quote: `משפט ${id}`, block_index: block, start: 0 },
  });

  let word: WordCopy;
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: DataStore,
          useValue: {
            submission: (id: string) =>
              id === 'docx'
                ? { id, drive_file_id: 'f1', drive_mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', drive_file_name: 'פרק א.docx' }
                : id === 'gdoc'
                  ? { id, drive_file_id: 'f2', drive_mime_type: 'application/vnd.google-apps.document', drive_file_name: 'פרק א' }
                  : { id, drive_file_id: null, drive_mime_type: null, drive_file_name: null },
            roundFor: () => ({ id: 'r2' }),
            annotations: () => [
              note('late', 'accepted', 5),
              note('pending', 'pending', 1),
              note('gone', 'dismissed', 2),
              note('early', 'edited', 0),
              note('old', 'accepted', 0, 'r1'),
            ],
          },
        },
        { provide: DriveApi, useValue: {} },
      ],
    });
    word = TestBed.inject(WordCopy);
  });

  it('takes only what she accepted or rewrote in this round, in reading order', () => {
    expect(word.notes('docx').map((n) => n.id)).toEqual(['early', 'late']);
  });

  it('offers the Word copy for a Word file in Drive only', () => {
    expect(word.isWord('docx')).toBe(true);
    expect(word.isWord('gdoc')).toBe(false);
    expect(word.isWord('typed')).toBe(false);
  });
});
