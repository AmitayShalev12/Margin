import { stationDetail } from './stage-of';

/**
 * Standing on one station of the process: who handed it in, and who did not.
 *
 * Not the same as where each student is now. A student three stations on has
 * still handed this one in, and one who skipped it is still missing from it.
 */
describe('one station of the process', () => {
  const tasks = [
    { id: 't1', title: 'שאלת המחקר' },
    { id: 't2', title: 'שאלונים' },
    { id: 't3', title: 'הצעת המחקר' },
  ];
  const students = [
    { id: 'noa', full_name: 'נועה' },
    { id: 'dana', full_name: 'דנה' },
    { id: 'tamar', full_name: 'תמר' },
  ];
  const papers = [
    { id: 'p1', assignment_id: 't1', student_id: 'noa' },
    { id: 'p2', assignment_id: 't3', student_id: 'noa' },
    { id: 'p3', assignment_id: 't1', student_id: 'dana' },
    { id: 'p4', assignment_id: 't2', student_id: 'dana' },
  ];

  it('lists who handed it in, each with her paper for that station', () => {
    const detail = stationDetail(tasks, students, papers, 't1')!;

    expect(detail.number).toBe(1);
    expect(detail.handedIn.map((r) => [r.student.id, r.paperId])).toEqual([
      ['noa', 'p1'],
      ['dana', 'p3'],
    ]);
    expect(detail.missing.map((s) => s.id)).toEqual(['tamar']);
  });

  it('counts a student who went on past it without it as missing', () => {
    const detail = stationDetail(tasks, students, papers, 't2')!;

    expect(detail.handedIn.map((r) => r.student.id)).toEqual(['dana']);
    expect(detail.missing.map((s) => s.id)).toEqual(['noa', 'tamar']);
  });

  it('is nothing when no station is open, or the station has gone', () => {
    expect(stationDetail(tasks, students, papers, null)).toBeNull();
    expect(stationDetail(tasks, students, papers, 'removed')).toBeNull();
  });
});
