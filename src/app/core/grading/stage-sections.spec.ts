import { SEMINAR_STAGES } from '../tasks/seminar-map';
import { sectionsForStage, stageSectionKeys, standingScores } from './stage-sections';

/**
 * One rubric, scored part by part.
 *
 * "לא ממש ניתן לתת ציון על כל שלב, כי שלב בנוי על שלב, ולפעמים חלק מסוים נבחן
 * יותר מפעם אחת. אני רוצה הערות וציון יחסי בסעיפים הרלוונטיים לאחר בדיקת כל חלק."
 */

/** Her rubric's seventeen sections, by number. */
const RUBRIC = [
  '1.1', '1.2', '1.3', '1.4',
  '2.1', '2.2', '2.3', '2.4', '2.5', '2.6',
  '3.1', '3.2', '3.3', '3.4', '3.5',
  '4.1', '4.2',
].map((key) => ({ key }));

const keysOf = (list: { key: string }[]) => list.map((c) => c.key);

describe('which sections a stage is checked on', () => {
  it('reads them off the sections her proposal took each line from', () => {
    expect(stageSectionKeys(SEMINAR_STAGES[0])).toEqual(['1.1', '1.2', '1.3']);
    expect(stageSectionKeys(SEMINAR_STAGES[2])).toEqual(['2.1', '2.3', '2.6']);
  });

  it('adds nothing for a line of her own marked new, nor for a note in brackets', () => {
    // Stage 2: two lines from 3.2, three new ones, one "(מכין ל־3.1)".
    expect(stageSectionKeys(SEMINAR_STAGES[1])).toEqual(['3.2']);
  });

  it('reads a range and a whole section', () => {
    const intro = stageSectionKeys('ההקדמות')!;
    expect(intro).toEqual(expect.arrayContaining(['1.4', '1.1', '1.2', '1.3', '4.2', '4']));
  });

  it('gives a stage its own sections of the rubric, a whole section with its parts', () => {
    const proposal = sectionsForStage(RUBRIC, 'הצעת המחקר', false);

    expect(keysOf(proposal)).toEqual(['1.1', '1.2', '1.3', '2.4', '3.1', '3.2', '4.1', '4.2']);
  });

  it('checks the last stage, the full paper, on the whole rubric', () => {
    expect(sectionsForStage(RUBRIC, SEMINAR_STAGES[15], true)).toHaveLength(17);
  });

  it('checks a task that is not on her map on the whole rubric', () => {
    expect(sectionsForStage(RUBRIC, 'טיוטה ראשונה', false)).toHaveLength(17);
  });

  it('checks on the whole rubric when the rubric has no numbers to match', () => {
    const plain = [{ key: 'id-a' }, { key: 'id-b' }];

    expect(sectionsForStage(plain, SEMINAR_STAGES[0], false)).toHaveLength(2);
  });
});

describe('each section at its latest score', () => {
  const stages = [
    { title: 'שאלת המחקר', paperId: 'p1' },
    { title: 'שאלונים', paperId: null },
    { title: 'הצעת המחקר', paperId: 'p4' },
  ];

  it('keeps the later stage, and what the section got before it', () => {
    const standing = standingScores(stages, [
      { submission_id: 'p1', category_id: '1.1', points: 2 },
      { submission_id: 'p4', category_id: '1.1', points: 3 },
      { submission_id: 'p1', category_id: '1.2', points: 1 },
    ]);

    expect(standing.get('1.1')).toEqual({
      points: 3,
      stage: 'הצעת המחקר',
      paperId: 'p4',
      earlier: [{ stage: 'שאלת המחקר', points: 2 }],
    });
    expect(standing.get('1.2')).toMatchObject({ points: 1, stage: 'שאלת המחקר', earlier: [] });
  });

  it('goes by the order of the stages, not by which score was typed last', () => {
    // The early stage's score listed last, as if typed later.
    const standing = standingScores(stages, [
      { submission_id: 'p4', category_id: '1.1', points: 3 },
      { submission_id: 'p1', category_id: '1.1', points: 1 },
    ]);

    expect(standing.get('1.1')?.points).toBe(3);
  });

  it('leaves out a section not scored yet, and a cleared score', () => {
    const standing = standingScores(stages, [{ submission_id: 'p1', category_id: '2.1', points: null }]);

    expect(standing.size).toBe(0);
  });
});
