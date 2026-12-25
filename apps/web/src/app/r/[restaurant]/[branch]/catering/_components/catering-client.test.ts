import { describe, expect, it, vi } from 'vitest';
import { declineQuote, payQuote } from './catering-client';

const { rpc, invoke } = vi.hoisted(() => ({ rpc: vi.fn(), invoke: vi.fn() }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ rpc, functions: { invoke } }) }));

describe('why a catering call was refused', () => {
  it.each([
    ['', 'TypeError: Failed to fetch', 'network'],
    // Safari's words for the same.
    ['', 'TypeError: Load failed', 'network'],
    ['42501', 'permission denied for function decline_catering_quote', 'not_signed_in'],
    ['PGRST303', 'JWT expired', 'not_signed_in'],
    ['P0001', 'not_open', 'not_open'],
  ])('a database call: %s %s', async (code, message, expected) => {
    rpc.mockResolvedValueOnce({ error: { code, message } });
    expect((await declineQuote('q'))?.code).toBe(expected);
  });

  it.each([
    [new TypeError('Failed to fetch'), 'network'],
    [new Response('{"error":"too_many_links"}', { status: 429 }), 'too_many_links'],
    [new Response('Bad gateway', { status: 502 }), 'generic'],
  ])('the function: %s', async (context, expected) => {
    invoke.mockResolvedValueOnce({ data: null, error: { context } });
    expect((await payQuote('q')).error?.code).toBe(expected);
  });
});
