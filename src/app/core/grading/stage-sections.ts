import { proposedRubricFor } from './stage-rubrics';

/**
 * Which sections of her one rubric a stage is checked on.
 *
 * She said it plainly after seeing a hundred-point form per stage: a stage
 * cannot be given a grade of its own, "כי שלב בנוי על שלב, ולפעמים חלק מסוים
 * נבחן יותר מפעם אחת". What she wants after each part is checked is notes, and
 * a score on the sections of the course rubric that the part is about, out of
 * what each section is worth there.
 *
 * The map of which sections belong to which stage is the one she already
 * approved: every line of her proposal for dividing the grade names the
 * section of the supervisor's rubric it was taken from ("2.1 (8)", "1.1–1.3",
 * "4 (5)"). Lines marked "חדש" have no section, and add none.
 *
 * Returns the section numbers, or null when the task is not a stage of her map
 * (or is its last stage, the full paper): such a task is checked on the whole
 * rubric.
 */
export function stageSectionKeys(taskTitle: string): string[] | null {
  const lines = proposedRubricFor(taskTitle);
  if (!lines.length) return null;

  const keys = new Set<string>();
  for (const line of lines) {
    // What is in brackets is a weight, or a note: "(8)", "(חצי מ־8)", "(מכין ל־3.4)".
    const text = line.source.replace(/\([^)]*\)/g, ' ');
    const range = /(\d+)\.(\d+)\s*[–-]\s*\1\.(\d+)/.exec(text);
    if (range) {
      for (let n = Number(range[2]); n <= Number(range[3]); n++) keys.add(`${range[1]}.${n}`);
      continue;
    }
    for (const match of text.matchAll(/(?<![\d.])\d+(?:\.\d+)?(?![\d.])/g)) keys.add(match[0]);
  }
  return [...keys];
}

/**
 * The criteria of her rubric that a stage is scored on.
 *
 * A key "4" stands for the whole of section 4, its 4.1 and 4.2. When her rubric
 * carries no numbers at all there is nothing to match against, and the stage
 * is checked on all of it rather than on none.
 */
export function sectionsForStage<C extends { key: string }>(
  rubric: readonly C[],
  taskTitle: string,
  isLastStage: boolean,
): C[] {
  const keys = isLastStage ? null : stageSectionKeys(taskTitle);
  if (!keys) return [...rubric];
  if (!rubric.some((c) => /^\d/.test(c.key))) return [...rubric];
  return rubric.filter((c) => keys.some((k) => c.key === k || c.key.startsWith(`${k}.`)));
}

/** One section of her rubric as it stands for a student, across all her papers. */
export interface StandingScore {
  points: number;
  /** The stage it was last scored at. */
  stage: string;
  paperId: string;
  /** What the same section got at earlier stages, oldest first. */
  earlier: { stage: string; points: number }[];
}

/**
 * Each section at its latest score.
 *
 * A stage builds on the one before it, and a section checked again is checked
 * on the newer, better text: so the later stage's score is the one that
 * counts, and the earlier ones are kept beside it to show how it moved. "Later"
 * is by the order of the stages, not by when she typed: re-reading an early
 * stage in March does not make it the newest version of the paper.
 */
export function standingScores(
  stages: readonly { title: string; paperId: string | null }[],
  scores: readonly { submission_id: string; category_id: string; points: number | null }[],
): Map<string, StandingScore> {
  const standing = new Map<string, StandingScore>();
  for (const stage of stages) {
    if (!stage.paperId) continue;
    for (const score of scores) {
      if (score.submission_id !== stage.paperId || score.points === null) continue;
      const before = standing.get(score.category_id);
      standing.set(score.category_id, {
        points: score.points,
        stage: stage.title,
        paperId: stage.paperId,
        earlier: before
          ? [...before.earlier, { stage: before.stage, points: before.points }]
          : [],
      });
    }
  }
  return standing;
}
