import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS bench module
import { grade } from '../bench/grade.mjs';

describe('grade', () => {
  it('needs every fact for correct', () => {
    const r = grade('Status 413, formerly Payload Too Large.', [['\\b413\\b'], ['payload too large', 'request entity too large']]);
    expect(r).toEqual({ hits: [true, true], score: 1, correct: true });
    const p = grade('It is 413.', [['\\b413\\b'], ['payload too large']]);
    expect(p.correct).toBe(false);
    expect(p.score).toBe(0.5);
  });

  it('ignores thousands separators and markdown', () => {
    expect(grade('The window is **65,535** octets.', [['\\b65535\\b']]).correct).toBe(true);
    expect(grade('range 32 768 to 60 999', [['\\b32768\\b'], ['\\b60999\\b']]).correct).toBe(true);
  });

  it('handles empty answers', () => {
    expect(grade(undefined, [['x']]).correct).toBe(false);
  });
});
