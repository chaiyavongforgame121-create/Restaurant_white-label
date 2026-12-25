import { expect, it, vi } from 'vitest';
import { staffRpc } from './quote-client';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ rpc }) }));

it.each([
  ['', 'TypeError: Failed to fetch', 'network'],
  // Safari's words for the same.
  ['', 'TypeError: Load failed', 'network'],
  ['42501', 'permission denied for function catering_refund_done', 'not_signed_in'],
  ['PGRST303', 'JWT expired', 'not_signed_in'],
  ['P0001', 'forbidden', 'forbidden'],
  ['P0001', 'nothing_due', 'nothing_due'],
])('says why a staff call was refused: %s %s', async (code, message, expected) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  rpc.mockResolvedValueOnce({ data: null, error: { code, message } });
  expect((await staffRpc('catering_refund_done', { p_quote_id: 'q' })).error?.code).toBe(expected);
});
