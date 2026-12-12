import { describe, expect, it } from 'vitest';
import { isPaperReadingAllowed } from './paper-access';

describe('isPaperReadingAllowed', () => {
  it('allows reading when capabilities are missing (local / master default)', () => {
    expect(isPaperReadingAllowed(undefined)).toBe(true);
    expect(isPaperReadingAllowed(null)).toBe(true);
    expect(isPaperReadingAllowed({})).toBe(true);
  });

  it('blocks session share viewers and keeps master open', () => {
    expect(isPaperReadingAllowed({ accessKind: 'session', paperReading: false })).toBe(false);
    expect(isPaperReadingAllowed({ accessKind: 'session' })).toBe(false);
    expect(isPaperReadingAllowed({ accessKind: 'master', paperReading: true })).toBe(true);
    expect(isPaperReadingAllowed({ paperReading: false })).toBe(false);
  });
});
