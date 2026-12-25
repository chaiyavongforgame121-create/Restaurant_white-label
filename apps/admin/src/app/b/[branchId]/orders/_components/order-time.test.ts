import { describe, expect, it } from 'vitest';
import { formatOrderTime } from './order-time';

describe('formatOrderTime', () => {
  it("prints the branch's day and hour, whatever the machine's zone is", () => {
    const at = '2026-12-25T05:30:00Z';
    expect(formatOrderTime(at, 'en-US', 'America/Chicago', { month: 'short', day: 'numeric' })).toBe('Dec 24');
    expect(formatOrderTime(at, 'en-US', 'America/Chicago', { hour: 'numeric', minute: '2-digit' })).toMatch(/^11:30\sPM$/);
    expect(formatOrderTime(at, 'en-US', 'Asia/Bangkok', { hour: 'numeric', minute: '2-digit' })).toMatch(/^12:30\sPM$/);
  });
});
