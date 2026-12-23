/**
 * The test course's rubric: the shape of the supervisor's rubric, seventeen
 * sections worth 100 points, with the weights of the final grade.
 *
 * Section numbers and points as her proposal for dividing the grade lists
 * them, so a test course is scored part by part exactly as hers is. No grades
 * of any real student are in it.
 */
export const TEST_RUBRIC = {
  criteria: [
    { code: '1.1', section: 'נושא העבודה והתקציר', name: 'נושא ממוקד', maxPoints: 3 },
    { code: '1.2', section: 'נושא העבודה והתקציר', name: 'מסר חברתי/ערכי/לימודי', maxPoints: 2 },
    { code: '1.3', section: 'נושא העבודה והתקציר', name: 'מקוריות וחידוש', maxPoints: 3 },
    { code: '1.4', section: 'נושא העבודה והתקציר', name: 'תקציר', maxPoints: 2 },
    { code: '2.1', section: 'פרק תאורטי', name: 'סקירת מחקר', maxPoints: 8 },
    { code: '2.2', section: 'פרק תאורטי', name: 'שילוב מקורות חב״ד', maxPoints: 3 },
    { code: '2.3', section: 'פרק תאורטי', name: 'ניתוח מקורות', maxPoints: 7 },
    { code: '2.4', section: 'פרק תאורטי', name: 'השערות ומשתנים', maxPoints: 8 },
    { code: '2.5', section: 'פרק תאורטי', name: 'מבנה', maxPoints: 8 },
    { code: '2.6', section: 'פרק תאורטי', name: 'ביבליוגרפיה', maxPoints: 8 },
    { code: '3.1', section: 'פרק מחקרי', name: 'מדגם', maxPoints: 8 },
    { code: '3.2', section: 'פרק מחקרי', name: 'כלים', maxPoints: 8 },
    { code: '3.3', section: 'פרק מחקרי', name: 'דיווח נתונים', maxPoints: 8 },
    { code: '3.4', section: 'פרק מחקרי', name: 'סטטיסטיקה', maxPoints: 6 },
    { code: '3.5', section: 'פרק מחקרי', name: 'דיון ומסקנות', maxPoints: 13 },
    { code: '4.1', section: 'דרך ההגשה', name: 'עברית תקנית', maxPoints: 3 },
    { code: '4.2', section: 'דרך ההגשה', name: 'הגשה נאה', maxPoints: 2 },
  ],
  weights: [
    { name: 'ציון העבודה', percent: 65 },
    { name: 'מטלות שוטפות', percent: 25 },
    { name: 'פרזנטציה', percent: 10 },
  ],
} as const;
