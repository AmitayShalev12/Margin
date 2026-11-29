/**
 * The stages of a seminar paper, from the process map the client sent.
 * Her temporary wordings are kept as they are, for her to correct in the task list.
 */
export const SEMINAR_STAGES: readonly string[] = [
  'שאלת המחקר',
  'שאלונים',
  '5 מאמרים',
  'הצעת המחקר',
  'משתנה ראשון',
  'פרק א׳: כל הרקע התיאורטי',
  'השערות המחקר',
  'פרק ב׳: שיטת המחקר',
  'פרק ג׳: תוצאות המחקר',
  'קובץ נתונים',
  'קובץ אקסל מנותח',
  'פרק ג׳ עם פירוש לתוצאות',
  'פרק ד׳: דיון ומסקנות',
  'ההקדמות',
  'רשימה ביבליוגרפית',
  'הגשת העבודה המלאה המתוקנת לציון',
];

/**
 * The three parts of her map, each named by the station it begins at.
 *
 * Her drawing is not one row of sixteen boxes: it gathers the research, then
 * opens the paper's own file, then carries on writing in that file. Showing
 * the stations under those headings is most of what makes the screen look
 * like the page she drew.
 *
 * Worked out from the stations' names and never stored, so nothing has to be
 * kept in step: a station she adds joins the part of the one before it, and a
 * course whose stations are not these simply has no headings.
 */
const SEMINAR_PHASES: readonly { title: string; note: string | null; startsAt: string }[] = [
  { title: 'גיבוש המחקר', note: null, startsAt: 'שאלת המחקר' },
  {
    title: 'קובץ העבודה בסמינריון',
    note: 'הקובץ המרכזי שמלווה את כתיבת העבודה',
    startsAt: 'משתנה ראשון',
  },
  { title: 'המשך הכתיבה באותו קובץ', note: null, startsAt: 'פרק ד׳: דיון ומסקנות' },
];

/** What a station is made of, where her map lists it under the box. */
const SEMINAR_PARTS: Readonly<Record<string, readonly string[]>> = {
  'פרק א׳: כל הרקע התיאורטי': ['משתנה ראשון', 'משתנה שני', 'הקשר בין המשתנים', 'משתנה רביעי'],
  'פרק ב׳: שיטת המחקר': ['נבדקים', 'כלי המחקר', 'הליך'],
  ההקדמות: ['מבוא', 'תקציר', 'פתח דבר', 'תוכן עניינים'],
};

/** Quote marks and spacing aside: she retypes these names, and ׳ comes out as '. */
const plain = (text: string) =>
  text
    .replace(/['’׳״"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export interface MapPhase<T> {
  /** Null for stations that come before any named part, or when none is named. */
  title: string | null;
  note: string | null;
  stations: T[];
}

/** The stations in order, gathered under the parts of her map. */
export function phasesOf<T extends { title: string }>(stations: readonly T[]): MapPhase<T>[] {
  const phases: MapPhase<T>[] = [];
  for (const station of stations) {
    const starts = SEMINAR_PHASES.find((p) => plain(p.startsAt) === plain(station.title));
    if (starts && !phases.some((p) => p.title === starts.title)) {
      phases.push({ title: starts.title, note: starts.note, stations: [station] });
    } else if (phases.length) {
      phases[phases.length - 1].stations.push(station);
    } else {
      phases.push({ title: null, note: null, stations: [station] });
    }
  }
  return phases;
}

/** What her map lists under a station, or nothing. */
export function partsOf(title: string): readonly string[] {
  const key = Object.keys(SEMINAR_PARTS).find((name) => plain(name) === plain(title));
  return key ? SEMINAR_PARTS[key] : [];
}
