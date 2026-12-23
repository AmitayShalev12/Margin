/** One task on a student's card: what she handed in for it. A stage has no grade of its own. */
export interface CardRow {
  taskId: string;
  number: number;
  title: string;
  paperId: string | null;
  /** The day it came in, as text ready to show; null when missing. */
  handedIn: string | null;
}

/**
 * What came in and what did not.
 *
 * There was an average of the stages' scores here. A stage is not graded on
 * its own any more — each is scored on its sections of her one rubric — so an
 * average of stages would be a grade made of things that are not grades. Her
 * grade is on the grade form, section by section.
 */
export interface CardSummary {
  handedIn: number;
  missing: number;
}

export function summarise(rows: readonly CardRow[]): CardSummary {
  return {
    handedIn: rows.filter((r) => r.paperId).length,
    missing: rows.filter((r) => !r.paperId).length,
  };
}

/**
 * The grade sheet as plain text, to paste into a message or an email.
 *
 * Only what the student may see about herself: her name, the course, each
 * stage with whether it was handed in and its score. Nothing about anyone else.
 */
export function gradeSheetText(input: {
  student: string;
  course: string;
  rows: readonly CardRow[];
  /** Her form as it stands, said in one line; nothing when there is no form. */
  form?: { points: number; outOf: number; open: number } | null;
}): string {
  const summary = summarise(input.rows);
  const lines = input.rows.map((row) => {
    const state = row.paperId ? `הוגש${row.handedIn ? ` (${row.handedIn})` : ''}` : 'עוד לא הוגש';
    return `${row.number}. ${row.title}: ${state}`;
  });
  return [
    `גיליון ציונים: ${input.student}`,
    input.course,
    '',
    ...lines,
    '',
    `הוגשו ${summary.handedIn} מתוך ${input.rows.length} שלבים.`,
    ...(input.form && input.form.outOf
      ? [
          input.form.open
            ? `טופס ההערכה עד עכשיו: ${input.form.points} נקודות, ועוד ${input.form.open === 1 ? 'סעיף אחד' : `${input.form.open} סעיפים`} שלא נבדקו.`
            : `טופס ההערכה: ${input.form.points} מתוך ${input.form.outOf}.`,
        ]
      : []),
  ].join('\n');
}
