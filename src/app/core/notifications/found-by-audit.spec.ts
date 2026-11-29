import { localDay } from '../dates/hebrew-date';
import { Annotation, Submission } from '../models';
import { submittedAt } from '../presentation/submission-status';
import { latePapers } from '../progress/traffic-light';
import { waitingFor } from './waiting';

/**
 * Faults found by reading the app end to end on 29.11.2026, kept from coming
 * back. Each is something she would have seen: a paper said to be ready that
 * was not, a date a day off, a late paper not marked late.
 */

const paper = (id: string) =>
  ({ id, assignment_id: 't1', student_id: 's1', status: 'submitted' }) as unknown as Submission;
const note = (id: string, round: string, status: string) =>
  ({ id, submission_id: 'p1', round_id: round, status }) as unknown as Annotation;
const name = () => 'נועה';

describe('a paper handed in again', () => {
  const firstRound = [note('a1', 'r1', 'accepted'), note('a2', 'r1', 'pending')];

  it('is new work, whatever was decided on the version before', () => {
    const items = waitingFor([paper('p1')], firstRound, name, () => 'r2');

    expect(items.map((i) => i.kind)).toEqual(['new']);
  });

  it('counts the notes of the round it stands at', () => {
    const now = [...firstRound, note('a3', 'r2', 'pending')];
    const items = waitingFor([paper('p1')], now, name, () => 'r2');

    expect(items.map((i) => i.short)).toEqual(['הערה אחת להחלטה']);
  });

  it('is ready to send only when this round has notes she stood behind', () => {
    const now = [...firstRound, note('a3', 'r2', 'edited')];

    expect(waitingFor([paper('p1')], now, name, () => 'r2').map((i) => i.kind)).toEqual(['send']);
  });
});

describe('the day a paper came in', () => {
  // Half past midnight on the 13th, on whatever clock the test runs by.
  const afterMidnight = new Date(2026, 10, 13, 0, 30).toISOString();

  it('is the day on her clock, not the day in London', () => {
    expect(localDay(afterMidnight)).toBe('2026-11-13');
  });

  it('leaves a plain date as it is', () => {
    expect(localDay('2026-11-12')).toBe('2026-11-12');
    expect(localDay(null)).toBeNull();
  });

  it('shows the same day beside the time', () => {
    expect(submittedAt(afterMidnight)).toContain('13.11.2026');
  });

  it('marks a paper late when it came in half an hour after the deadline day ended', () => {
    const late = latePapers(
      [{ id: 't1', due: '2026-11-12' }],
      [
        {
          assignment_id: 't1',
          created_at: afterMidnight,
          drive_created_at: null,
          status: 'submitted',
        } as never,
      ],
    );

    expect(late.map((l) => l.taskId)).toEqual(['t1']);
  });
});
