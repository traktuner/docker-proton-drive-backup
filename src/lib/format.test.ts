import { describe, it, expect } from 'vitest';
import { formatBytes, formatDuration, sourcesLabel } from '@/lib/format';

describe('formatBytes', () => {
  it('compact (default): 1 decimal below 10 with a unit, else 0', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(10 * 1024)).toBe('10 KB');
    expect(formatBytes(1024 ** 3)).toBe('1.0 GB');
  });

  it('precise: 2 below 10, 1 below 100, else 0', () => {
    expect(formatBytes(1024, 'precise')).toBe('1.00 KB');
    expect(formatBytes(15 * 1024, 'precise')).toBe('15.0 KB');
    expect(formatBytes(150 * 1024, 'precise')).toBe('150 KB');
  });

  it('caps at the largest unit (TB)', () => {
    expect(formatBytes(5 * 1024 ** 4)).toBe('5.0 TB');
  });
});

describe('formatDuration', () => {
  it('rounds to words a person can plan with', () => {
    expect(formatDuration(20)).toBe('under a minute');
    expect(formatDuration(130)).toBe('2 min');
    expect(formatDuration(89 * 60)).toBe('89 min');
    expect(formatDuration(5 * 3600 + 20 * 60)).toBe('5 h 20 min');
    expect(formatDuration(2 * 3600 + 59 * 60)).toBe('3 h');
    expect(formatDuration(394_000 * 0.18)).toBe('19 h 40 min');
    expect(formatDuration(4.4 * 86400)).toBe('4.5 days');
    expect(formatDuration(15.2 * 86400)).toBe('15 days');
  });
});

describe('sourcesLabel', () => {
  it('shows the source path like the Local files breadcrumb', () => {
    expect(sourcesLabel(['/sources/tom-truenas/thomas/Fotos'])).toBe('sources/tom-truenas/thomas/Fotos');
    expect(sourcesLabel(['/sources//nas/photos/'])).toBe('sources/nas/photos');
  });
  it('names the first source and counts the others', () => {
    expect(sourcesLabel(['/sources/a', '/sources/b', '/sources/c'])).toBe('sources/a + 2 more');
  });
  it('handles the root and an empty list', () => {
    expect(sourcesLabel(['/'])).toBe('/');
    expect(sourcesLabel([])).toBe('no source');
  });
});
