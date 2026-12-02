import { processParts } from './scoring';

/**
 * The course grade from the whole process, as her own proposal puts it:
 * the ongoing tasks are the average of stages 1-15, and stage 16 is the paper.
 */
describe('the parts of the grade that come from the process', () => {
  it('takes the last stage as the paper, and averages the ones before it', () => {
    const parts = processParts([80, 90, null, 70, 95]);

    expect(parts.paper).toBe(95);
    // (80 + 90 + 70) / 3
    expect(parts.ongoing).toBe(80);
    expect(parts.counted).toBe(3);
  });

  it('leaves a stage not yet scored out of the average, rather than counting it as zero', () => {
    expect(processParts([100, null, null, null]).ongoing).toBe(100);
  });

  it('has no paper grade until the last stage is scored', () => {
    expect(processParts([80, 90, null]).paper).toBeNull();
  });

  it('keeps one decimal, so rounding happens once', () => {
    expect(processParts([80, 85, 85, 0]).ongoing).toBe(83.3);
  });

  it('has nothing to average with one stage, so the ongoing part stays hers to type', () => {
    expect(processParts([75])).toEqual({ paper: 75, ongoing: null, counted: 0 });
    expect(processParts([])).toEqual({ paper: null, ongoing: null, counted: 0 });
  });
});
