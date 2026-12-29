import { db, type Json } from './db';
import { currentWindows, digestDue, digestLine, localDayEnd, localTime, morningHour, type DigestData, type DigestLimits } from './digest-text';
import { notifyUser } from './notify';
import { formatWhen, LONG_RUN_NOTIFY_MS } from './runs';

// The morning summary (Settings → Notifications): once a day, for those who turned it on, one message with what
// finished since the last one, what waits for the user, what runs today and, if they chose that too, how much of
// their plans is used. Made by the cron at the hour they picked; a day with nothing to say sends nothing.

const DAY_MS = 86_400_000;
const LISTED = 20;
/** Summaries kept per account. */
const KEEP_DAYS = 60;

/** Make the summaries that are due. How many were sent. */
export async function sendDigests(until = Infinity, now = Date.now()): Promise<number> {
  const sql = db();
  let after: string | null = null;
  let sent = 0;
  let attempted = 0;
  // Advance by a stable key. Accounts in other time zones at the front of the list can't hide due ones.
  while (Date.now() < until && attempted < 50) {
    const rows: { id: string; timezone: string; hour: unknown; last: Date | null }[] = await sql`
      select p.id, p.timezone, p.settings->'morningHour' as hour, (select max(d.created_at) from public.digests d where d.user_id = p.id) as last
      from public.profiles p where p.settings @> '{"morningSummary": true}'::jsonb
        ${after ? sql`and p.id > ${after}` : sql``} order by p.id limit 500`;
    for (const r of rows) {
      if (Date.now() >= until || attempted >= 50) break;
      if (!digestDue({ hour: morningHour(r.hour), zone: r.timezone, last: r.last?.getTime() ?? null, now })) continue;
      attempted++;
      try {
        const d = await makeDigest(r.id, { replaceBefore: r.last ? new Date(r.last.getTime() + 1) : null, now });
        if (!d || d.data.quiet) continue;
        const saved = await notifyUser(
          { userId: r.id, kind: 'digest', title: 'Your morning summary', body: digestLine(d.data, (iso) => formatWhen(Date.parse(iso), r.timezone, now), now), url: '/app/summary', tag: 'digest' },
          sql`exists (select 1 from public.profiles where id = ${r.id} and settings @> '{"morningSummary": true}'::jsonb
            and (${!d.data.limits.length} or settings @> '{"morningLimits": true}'::jsonb))`,
        );
        if (saved) sent++;
      } catch (e) {
        console.warn('digest failed', (e as Error).message);
      }
    }
    if (rows.length < 500) break;
    after = rows[rows.length - 1].id;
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
  const automatic = o.replaceBefore !== undefined;
  if (automatic && p.settings.morningSummary !== true) return null;
  const { day } = localTime(now, p.timezone);
  const [prev] = await sql`select day::text as day, since, created_at from public.digests where user_id = ${userId} order by created_at desc limit 1`;
  // Since the last one (for one made again the same day, since that one began), or a day; never more than a week.
  const from = prev ? new Date(prev.day === day ? prev.since : prev.created_at).getTime() : now - DAY_MS;
  const since = new Date(Math.max(from, now - 7 * DAY_MS));
  const withLimits = p.settings.morningSummary === true && p.settings.morningLimits === true;
  const data = await collect(userId, since, localDayEnd(now, p.timezone), now, withLimits);
  // Collect without locks, then serialize the save with preference changes. An opt-out either wins
  // here or clears this summary's plan limits after it commits.
  const row = await sql.begin(async (tx) => {
    const [current] = await tx`select timezone, settings from public.profiles where id = ${userId} for share`;
    if (!current || current.timezone !== p.timezone) return null;
    if (automatic && (current.settings.morningSummary !== true || morningHour(current.settings.morningHour) !== morningHour(p.settings.morningHour))) return null;
    if (current.settings.morningSummary !== true || current.settings.morningLimits !== true) data.limits = [];
    const [saved] = await tx`
      insert into public.digests (user_id, day, since, data, created_at) values (${userId}, ${day}, ${since}, ${tx.json(data as unknown as Json)}, ${new Date(now)})
      on conflict (user_id, day) do update set since = excluded.since, data = excluded.data, created_at = excluded.created_at
      where ${!automatic ? tx`digests.created_at <= excluded.created_at` : o.replaceBefore ? tx`digests.created_at < ${o.replaceBefore}` : tx`false`}
      returning id`;
    return saved;
  });
  if (!row) return null;
  await sql`delete from public.digests where user_id = ${userId} and day < ${day}::date - ${KEEP_DAYS}::int`;
  return { id: row.id as string, day, data };
}

async function collect(userId: string, since: Date, endOfDay: Date, now: number, withLimits: boolean): Promise<DigestData> {
  const sql = db();
  const [runs, waiting, today, devices] = await Promise.all([
    // The last run of each task that ended since; not what one agent asked another, nor archived tasks.
    sql`
      select t.*, count(*) over ()::int as total, count(*) filter (where status = 'failed') over ()::int as failed_total from (
        select distinct on (r.session_id) r.session_id, r.agent_id, r.status, r.trigger, r.started_at, r.created_at, r.ended_at, coalesce(r.result, '') as result, coalesce(r.error, '') as error, s.title
        from public.runs r join public.sessions s on s.id = r.session_id
        where r.user_id = ${userId} and r.ended_at > ${since} and r.ended_at <= ${new Date(now)} and r.status in ('completed', 'failed') and r.trigger <> 'agent' and s.archived_at is null
        order by r.session_id, r.ended_at desc) t
      where status = 'failed' or trigger in ('schedule', 'link', 'folder')
        or ended_at - coalesce(started_at, created_at) >= ${LONG_RUN_NOTIFY_MS} * interval '1 millisecond'
      order by (status = 'failed') desc, ended_at desc limit ${LISTED}`,
    sql`
      select s.id as session_id, s.agent_id, s.title, count(*) over ()::int as total,
        case when r.status = 'paused' then 'limit' when exists (select 1 from public.approvals a where a.run_id = r.id and a.status = 'pending' and a.expires_at > ${new Date(now)}) then 'approval' else 'question' end as why
      from public.sessions s join public.runs r on r.session_id = s.id
      where s.user_id = ${userId} and s.archived_at is null
        and ((r.status = 'waiting' and not exists (
          select 1 from public.events e where e.run_id = r.id and e.type = 'tool' and e.status = 'awaiting_agent'
        )) or (r.status = 'paused' and r.wake_at is null and not r.pause_requested))
      order by r.updated_at desc limit ${LISTED}`,
    sql`
      select t.*, count(*) over ()::int as total from (
      select 'schedule' as kind, s.name, s.agent_id, s.next_run_at as at from public.schedules s join public.agents a on a.id = s.agent_id
      where s.user_id = ${userId} and s.enabled and a.archived_at is null and s.next_run_at > ${new Date(now)} and s.next_run_at < ${endOfDay}
      union all
      select 'goal', g.title, g.agent_id, g.next_check_in from public.goals g join public.agents a on a.id = g.agent_id
      where g.user_id = ${userId} and g.status = 'active' and g.check_in <> 'none' and a.archived_at is null and g.next_check_in > ${new Date(now)} and g.next_check_in < ${endOfDay}
      ) t order by at limit ${LISTED}`,
    withLimits
      ? sql`select plan_limits, plan_limits_at from public.devices where user_id = ${userId} and revoked_at is null and plan_limits is not null and plan_limits_at > ${new Date(now - 2 * DAY_MS)} order by plan_limits_at desc`
      : Promise.resolve([]),
  ]);
  // One report per app: the computer that read it last.
  const limits: DigestLimits[] = [];
  for (const d of devices) {
    for (const a of (Array.isArray(d.plan_limits) ? d.plan_limits : []) as Omit<DigestLimits, 'at'>[]) {
      if (!limits.some((l) => l.app === a.app)) limits.push({ ...a, windows: currentWindows(a.windows, now), at: new Date(d.plan_limits_at).getTime() });
    }
  }
  const data: DigestData = {
    finished: runs
      .sort((a, b) => +new Date(b.ended_at) - +new Date(a.ended_at))
      .map((r) => ({ sessionId: r.session_id, agentId: r.agent_id, title: r.title, failed: r.status === 'failed', at: new Date(r.ended_at).toISOString(), text: plain(r.status === 'failed' ? r.error : r.result) })),
    finishedTotal: runs[0]?.total ?? 0,
    failedTotal: runs[0]?.failed_total ?? 0,
    waiting: waiting.map((w) => ({ sessionId: w.session_id, agentId: w.agent_id, title: w.title, why: w.why })),
    waitingTotal: waiting[0]?.total ?? 0,
    todayTotal: today[0]?.total ?? 0,
    today: today.map((t) => ({ kind: t.kind, name: t.name, agentId: t.agent_id, at: new Date(t.at).toISOString() })),
    limits,
  };
  if (!data.finishedTotal && !data.waitingTotal && !data.today.length) data.quiet = true;
  return data;
}

const plain = (s: string) => s.replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
