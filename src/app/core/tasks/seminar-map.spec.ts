import { SEMINAR_STAGES, partsOf, phasesOf } from './seminar-map';

/**
 * Her map, as she drew it: three parts, and under some stations what they are
 * made of. Read from the stations' names, so it follows what she does to them.
 */
describe('the parts of her process map', () => {
  const stations = (titles: readonly string[]) => titles.map((title) => ({ title }));

  it('gathers the sixteen stations under the three parts of her drawing', () => {
    const phases = phasesOf(stations(SEMINAR_STAGES));

    expect(phases.map((p) => [p.title, p.stations.length])).toEqual([
      ['גיבוש המחקר', 4],
      ['קובץ העבודה בסמינריון', 8],
      ['המשך הכתיבה באותו קובץ', 4],
    ]);
    expect(phases[1].stations[0].title).toBe('משתנה ראשון');
    expect(phases[2].stations.at(-1)?.title).toBe('הגשת העבודה המלאה המתוקנת לציון');
  });

  it('puts a station she adds in the part of the one before it', () => {
    const titles = [...SEMINAR_STAGES];
    titles.splice(2, 0, 'ראיון מקדים');
    titles.push('מצגת');

    const phases = phasesOf(stations(titles));

    expect(phases[0].stations.map((s) => s.title)).toContain('ראיון מקדים');
    expect(phases[2].stations.at(-1)?.title).toBe('מצגת');
  });

  it('still finds a part when she retypes its first station with a plain apostrophe', () => {
    const phases = phasesOf(stations(['שאלת המחקר', "פרק ד': דיון ומסקנות"]));

    expect(phases.map((p) => p.title)).toEqual(['גיבוש המחקר', 'המשך הכתיבה באותו קובץ']);
  });

  it('gives a course with stations of its own one part with no heading', () => {
    const phases = phasesOf(stations(['טיוטה', 'גרסה סופית']));

    expect(phases).toHaveLength(1);
    expect(phases[0].title).toBeNull();
  });

  it('keeps a part once, even if its first station appears twice', () => {
    const phases = phasesOf(stations(['שאלת המחקר', 'שאלונים', 'שאלת המחקר']));

    expect(phases).toHaveLength(1);
    expect(phases[0].stations).toHaveLength(3);
  });

  it('lists what a station is made of, where her map does', () => {
    expect(partsOf('פרק ב׳: שיטת המחקר')).toEqual(['נבדקים', 'כלי המחקר', 'הליך']);
    expect(partsOf('ההקדמות')).toContain('תקציר');
    expect(partsOf('שאלונים')).toEqual([]);
  });
});
