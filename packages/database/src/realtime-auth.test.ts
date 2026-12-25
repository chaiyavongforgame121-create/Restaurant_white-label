import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { newTopic } from './realtime-auth';

const listen = (topic: string, supabase: SupabaseClient) =>
  supabase
    .channel(topic)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => {})
    .subscribe();

class DeadSocket {
  readyState = 0;
  send() {}
  close() {}
}

describe('newTopic', () => {
  it('lets a screen subscribe again while its last channel is still leaving', () => {
    // Its own socket: Node 20, which CI runs, has none and the client refuses to start without one.
    const supabase = createClient('http://localhost:1', 'key', { realtime: { transport: DeadSocket as never } });
    listen('orders', supabase);
    // What supabase-js does with a name in use: the reason for newTopic. If this stops throwing,
    // newTopic can go.
    expect(() => listen('orders', supabase)).toThrow(/after `subscribe/);

    listen(newTopic('orders'), supabase);
    expect(() => listen(newTopic('orders'), supabase)).not.toThrow();
    void supabase.removeAllChannels();
  });
});
