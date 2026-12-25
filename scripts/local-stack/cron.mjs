// What pg_cron and pg_net do on live: run the due rows of cron.job, and send the rows of net.http_request_queue.
const isLocal = (url) => { try { return ['127.0.0.1', 'localhost'].includes(new URL(url).hostname); } catch { return false; } };

const part = (field, value) => field.split(',').some((p) => {
  const [range, step = 1] = p.split('/'), [from, to = p.includes('/') ? Infinity : from] = range === '*' ? [0, Infinity] : range.split('-').map(Number);
  return value >= from && value <= to && (value - from) % step === 0;
});
export function isDue(schedule, at) { // at: a Date on a whole half minute, in UTC as on live
  if (/^\d+ seconds?$/.test(schedule)) return at.getTime() / 1000 % parseInt(schedule) === 0;
  const f = schedule.trim().split(/\s+/);
  return at.getUTCSeconds() === 0 && [at.getUTCMinutes(), at.getUTCHours(), at.getUTCDate(), at.getUTCMonth() + 1, at.getUTCDay()].every((v, i) => part(f[i], v));
}

export function cron(db) {
  let timer, sending = Promise.resolve();

  async function run(job) {
    const start = new Date().toISOString();
    let status = 'succeeded', message = '';
    try { await db.exec(job.command); } catch (e) { status = 'failed'; message = `ERROR: ${e.message}`; console.error(`cron: ${job.jobname}: ${e.message}`); }
    await db.query(`insert into cron.job_run_details (jobid, database, username, command, status, return_message, start_time, end_time) values ($1, 'postgres', $2, $3, $4, $5, $6, now())`, [job.jobid, job.username, job.command, status, message, start]);
    return { job: job.jobname, status, ...(message && { message }) };
  }
  // One name, or every job due at this moment.
  async function tick({ name, at } = {}) {
    const { rows } = await db.query(`select * from cron.job where active or jobname = $1 order by jobid`, [name ?? null]);
    const ran = [];
    for (const job of rows) if (name ? job.jobname === name : isDue(job.schedule, at)) ran.push(await run(job));
    return ran;
  }

  // Sends what is waiting, after what is being sent already. Only to this PC.
  const send = () => (sending = sending.catch(() => {}).then(async () => {
    const { rows } = await db.query(`with d as (delete from net.http_request_queue returning *) select id, method, url, headers, convert_from(body, 'UTF8') as body, timeout_milliseconds as ms from d order by id`);
    await Promise.all(rows.map(async (r) => {
      const out = { status: null, content: null, error: null };
      if (!isLocal(r.url)) out.error = 'refused: the local stack sends nothing outside this PC';
      else try {
        const res = await fetch(r.url, { method: r.method, headers: r.headers ?? {}, body: r.method === 'POST' ? r.body : undefined, redirect: 'manual', signal: AbortSignal.timeout(r.ms) });
        Object.assign(out, { status: res.status, content: await res.text() });
      } catch (e) { out.error = e.message; }
      if (out.error) console.error(`net: ${r.url}: ${out.error}`);
      await db.query(`insert into net._http_response (id, status_code, content, timed_out, error_msg) values ($1, $2, $3, $4, $5)`, [r.id, out.status, out.content, /timeout/i.test(out.error ?? ''), out.error]);
    }));
  }));

  return {
    tick, send,
    async start(listen) { await listen('net_wake', () => { send().catch((e) => console.error('net:', e.message)); }); },
    // Every half minute, as the jobs are written for either a minute or 30 seconds. What the PC slept through is not made up for.
    clock() {
      const next = () => {
        const at = (Math.floor(Date.now() / 30000) + 1) * 30000;
        timer = setTimeout(async () => { try { await tick({ at: new Date(at) }); } catch (e) { console.error('cron:', e.message); } next(); }, at - Date.now());
      };
      next();
    },
    stop: () => clearTimeout(timer),
  };
}
