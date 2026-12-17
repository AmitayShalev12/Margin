import { SEMINAR_STAGES } from '../tasks/seminar-map';
import { taskForFolder } from './file-name';

/**
 * A student who keeps each stage in a folder of its own, named for the stage
 * in her own words. These are the five folders one real student has.
 */
describe('a stage found from the name of the folder it is in', () => {
  const tasks = SEMINAR_STAGES.map((title) => ({ title }));
  const stageOf = (folder: string) => taskForFolder(folder, tasks)?.title ?? null;

  it('reads her folder names as the stages of the map', () => {
    expect(stageOf('רקע תאורטי')).toBe('פרק א׳: כל הרקע התיאורטי');
    expect(stageOf('שאלונים')).toBe('שאלונים');
    expect(stageOf('טופס הצעת מחקר')).toBe('הצעת המחקר');
    expect(stageOf('מאמרים ממוקדים')).toBe('5 מאמרים');
    expect(stageOf('מקורות - מאמרים')).toBe('5 מאמרים');
  });

  it('does not guess from a folder that names no stage', () => {
    expect(stageOf('תמונות')).toBeNull();
    expect(stageOf('ישן')).toBeNull();
  });

  it('finds nothing in a course whose stations are named another way', () => {
    const own = ['משימה 2', 'משימה 3'].map((title) => ({ title }));
    expect(taskForFolder('רקע תאורטי', own)).toBeNull();
  });

  it('finds a station named exactly like the folder', () => {
    const own = ['טיוטה', 'גרסה סופית'].map((title) => ({ title }));
    expect(taskForFolder('גרסה סופית', own)?.title).toBe('גרסה סופית');
  });
});
