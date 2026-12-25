import { db, type Json } from './db';
import { currentWindows, digestDue, digestLine, localTime, morningHour, type DigestData, type DigestLimits } from './digest-text';
import { notifyUser } from './notify';
import { formatWhen, shouldNotifyCompletion } from './runs';

// The morning summary (Settings → Notifications): once a day, for those who turned it on, one message with what
// finished since the last one, what waits for the user, what runs today and, if they chose that too, how much of
// their plans is used. Made by the cron at the hour they picked; a day with nothing to say sends nothing.

const DAY_MS = 86_400_000;
const LISTED = 20;
/** Summaries kept per account. */
const KEEP_DAYS = 60;

/** Make the summaries that are due. How many were sent. */
export async function sendDigests(until = Infinity, now = Date.now()): Promise<number> {
  const rows = await db()`
    select p.id, p.timezone, p.settings->'morningHour' as hour, (select max(d.created_at) from public.digests d where d.user_id = p.id) as last
    from public.profiles p where p.settings @> '{"morningSummary": true}'::jsonb order by last nulls first limit 2000`;
  const due = rows.filter((r) => digestDue({ hour: morningHour(r.hour), zone: r.timezone as string, last: r.last ? new Date(r.last).getTime() : null, now })).slice(0, 50);
  let sent = 0;
  for (const r of due) {
    if (Date.now() >= until) break;
    try {
      const d = await makeDigest(r.id as string, { replaceBefore: r.last ? new Date(new Date(r.last).getTime() + 1) : null, now });
      if (!d || d.data.quiet) continue;
      await notifyUser({ userId: r.id as string, kind: 'digest', title: 'Your morning summary', body: digestLine(d.data, (iso) => formatWhen(Date.parse(iso), r.timezone as string, now), now), url: '/app/summary', tag: 'digest' });
      sent++;
    } catch (e) {
      console.warn('digest failed', (e as Error).message); // tried again in a minute
    }
  }
  return sent;
}

/**
 * Save today's summary, over an earlier one of the same day. With `replaceBefore`, only over one made before that
 * (two calls at once make one); null when another call was first.
 */
export async function makeDigest(userId: string, o: { replaceBefore?: Date | null; now?: number } = {}): Promise<{ id: string; day: string; data: DigestData } | null> {
  const sql = db();
  const now = o.now ?? Date.now();
  const [p] = await sql`select timezone, settings from public.profiles where id = ${userId}`;
  if (!p) return null;
  const { day, minutes } = localTime(now, p.timezone as string);
  const [prev] = await sql`select day::text as day, since, created_at from public.digests where user_id = ${userId} order by day desc limit 1`;
  // Since the last one (for one made again the same day, since that one began), or a day; never more than a week.
  const from = prev ? new Date(prev.day === day ? prev.since : prev.created_at).getTime() : now - DAY_MS;
  const since = new Date(Math.max(from, now - 7 * DAY_MS));
  const data = await collect(userId, since, new Date(now + (24 * 60 - minutes) * 60_000), now, (p.settings as Record<string, unknown>)?.morningLimits === true);
  const [row] = await sql`
    insert into public.digests (user_id, day, since, data, created_at) values (${userId}, ${day}, ${since}, ${sql.json(data as unknown as Json)}, ${new Date(now)})
    on conflict (user_id, day) do update set since = excluded.since, data = excluded.data, created_at = excluded.created_at
    where ${o.replaceBefore === undefined ? sql`true` : o.replaceBefore ? sql`digests.created_at < ${o.replaceBefore}` : sql`false`}
    returning id`;
  if (!row) return null;
  await sql`delete from public.digests where user_id = ${userId} and day < ${day}::date - ${KEEP_DAYS}::int`;
  return { id: row.id as string, day, data };
}

async function collect(userId: string, since: Date, endOfDay: Date, now: number, withLimits: boolean): Promise<DigestData> {
  const sql = db();
  const [runs, waiting, today, devices] = await Promise.all([
    // The last run of each task that ended since; not what one agent asked another, nor archived tasks.
    sql`
      select * from (
        select distinct on (r.session_id) r.session_id, r.agent_id, r.status, r.trigger, r.started_at, r.created_at, r.ended_at, coalesce(r.result, '') as result, coalesce(r.error, '') as error, s.title
        from public.runs r join public.sessions s on s.id = r.session_id
        where r.user_id = ${userId} and r.ended_at > ${since} and r.ended_at <= ${new Date(now)} and r.status in ('completed', 'failed') and r.trigger <> 'agent' and s.archived_at is null
        order by r.session_id, r.ended_at desc) t
      order by ended_at desc limit 500`,
    sql`
      select s.id as session_id, s.agent_id, s.title,
        case when r.status = 'paused' then 'limit' when exists (select 1 from public.approvals a where a.run_id = r.id and a.status = 'pending' and a.expires_at > now()) then 'approval' else 'question' end as why
      from public.sessions s join public.runs r on r.session_id = s.id
      where s.user_id = ${userId} and s.archived_at is null and r.trigger <> 'agent'
        and (r.status = 'waiting' or (r.status = 'paused' and r.wake_at is null and not r.pause_requested))
      order by r.updated_at desc limit 500`,
    sql`
      select 'schedule' as kind, s.name, s.agent_id, s.next_run_at as at from public.schedules s join public.agents a on a.id = s.agent_id
      where s.user_id = ${userId} and s.enabled and a.archived_at is null and s.next_run_at > ${new Date(now)} and s.next_run_at < ${endOfDay}
      union all
      select 'goal', g.title, g.agent_id, g.next_check_in from public.goals g join public.agents a on a.id = g.agent_id
      where g.user_id = ${userId} and g.status = 'active' and g.check_in <> 'none' and a.archived_at is null and g.next_check_in > ${new Date(now)} and g.next_check_in < ${endOfDay}
      order by at limit ${LISTED}`,
    withLimits
      ? sql`select plan_limits, plan_limits_at from public.devices where user_id = ${userId} and revoked_at is null and plan_limits is not null and plan_limits_at > ${new Date(now - 2 * DAY_MS)} order by plan_limits_at desc`
      : Promise.resolve([]),
  ]);
  // A quick chat reply isn't news: the user was there.
  const news = runs.filter((r) => r.status === 'failed' || r.trigger === 'link' || r.trigger === 'folder' || shouldNotifyCompletion({ trigger: r.trigger, startedAt: r.started_at, createdAt: r.created_at, nowMs: new Date(r.ended_at).getTime() }));
  // One report per app: the computer that read it last.
  const limits: DigestLimits[] = [];
  for (const d of devices) {
    for (const a of (Array.isArray(d.plan_limits) ? d.plan_limits : []) as Omit<DigestLimits, 'at'>[]) {
      if (!limits.some((l) => l.app === a.app)) limits.push({ ...a, windows: currentWindows(a.windows, now), at: new Date(d.plan_limits_at).getTime() });
    }
  }
  const listed = [...news.filter((r) => r.status === 'failed'), ...news.filter((r) => r.status !== 'failed')].slice(0, LISTED);
  const data: DigestData = {
    finished: listed
      .sort((a, b) => +new Date(b.ended_at) - +new Date(a.ended_at))
      .map((r) => ({ sessionId: r.session_id, agentId: r.agent_id, title: r.title, failed: r.status === 'failed', at: new Date(r.ended_at).toISOString(), text: plain(r.status === 'failed' ? r.error : r.result) })),
    finishedTotal: news.length,
    waiting: waiting.slice(0, LISTED).map((w) => ({ sessionId: w.session_id, agentId: w.agent_id, title: w.title, why: w.why })),
    waitingTotal: waiting.length,
    today: today.map((t) => ({ kind: t.kind, name: t.name, agentId: t.agent_id, at: new Date(t.at).toISOString() })),
    limits,
  };
  if (!data.finishedTotal && !data.waitingTotal && !data.today.length) data.quiet = true;
  return data;
}

const plain = (s: string) => s.replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
