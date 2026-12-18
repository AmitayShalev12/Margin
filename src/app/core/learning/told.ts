import { AnnotationKind, CourseRuleKind } from '../models';

/**
 * What she said to the AI about one of its notes, as a rule of hers.
 *
 * She reads a drafted note and has something to say about it that a button
 * cannot carry: "not at this stage, because they have not learned it yet, but
 * do raise it from the proposal onward". Her words are kept exactly, with the
 * stage and the note they answer, and saved as one of her own rules. Every
 * later check in the course is sent her rules, and is told which stage it is
 * checking, so this is what makes "keep it for the next stages" hold.
 *
 * The student's sentence is deliberately left out: a rule is sent along with
 * other students' papers, and one student's text has no business there.
 */
export function toldRule(input: {
  stage: string | null;
  note: string;
  said: string;
  kept: boolean;
}): string {
  const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();
  const note = squeeze(input.note);
  const short = note.length > 240 ? `${note.slice(0, 240)}…` : note;
  const where = input.stage ? `בשלב "${squeeze(input.stage)}" ` : '';
  const decision = input.kept ? 'השאירה את ההערה' : 'הסירה את ההערה';
  return `${where}הוצעה ההערה: "${short}". המרצה ${decision} ואמרה: "${squeeze(input.said)}"`;
}

/**
 * Whether something she said in a conversation about a paper may be kept as a
 * rule. A rule goes out with other students' papers, so one that names this
 * student, or carries a run of words from her paper, is not kept. The model is
 * asked for neither; this is the check that it listened.
 */
export function keepableLesson(lesson: string, studentName: string, paper: readonly string[]): boolean {
  const plain = (text: string) =>
    text
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const said = plain(lesson);
  if (!said) return false;

  const words = said.split(' ');
  const names = plain(studentName).split(' ').filter(Boolean);
  // Both names, in either order: one alone is often an ordinary word.
  if (names.length && names.every((n) => words.includes(n))) return false;

  const text = ` ${paper.map(plain).join(' ')} `;
  for (let i = 0; i + COPIED_WORDS <= words.length; i++) {
    if (text.includes(` ${words.slice(i, i + COPIED_WORDS).join(' ')} `)) return false;
  }
  return true;
}

/** This many words in a row from the paper are its sentence, not her rule. */
const COPIED_WORDS = 6;

/** A note's kind as the kind of rule it becomes. Praise has no rule kind. */
export function ruleKindFor(kind: AnnotationKind): CourseRuleKind {
  return kind === 'praise' ? 'other' : kind;
}
