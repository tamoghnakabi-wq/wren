import { HttpError } from '@/lib/auth';
import { safeEqual } from '@/lib/crypto';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { json, route } from '@/lib/http';
import { notifyUser } from '@/lib/notify';
import { runCleanups } from '@/lib/cleanup';
import { sendDigests } from '@/lib/digest';
import { endOrphanedRuns, revokeUnclaimedDevices } from '@/lib/devices';
import { checkInGoals } from '@/lib/goals';
import { cleanUpCloudRun, endRemovedAgentRuns, kickRun, kickTick, resumeLimitedRuns, startTask, taskTx, tidyAsks } from '@/lib/runs';
import { dueSchedules, nextRunAfter } from '@/lib/schedules';

// Called every minute by pg_cron (Supabase) with the cron secret:
//  1. re-kick cloud runs whose tick died (lease expired) or whose retry is due, and carry on tasks that
//     were paused by a usage limit once it has reset
//  2. start due scheduled tasks
//  3. expire stale approvals and tell the user, and send morning summaries whose hour has come
//  4. unlink computers that never checked in with the sign-in they were handed (W-151), end the tasks
//     of computers that were unlinked (W-147) and what removed agents left unfinished (W-163)
//  5. finish cleaning up ended cloud runs whose commands weren't confirmed stopped
//  6. retry deletions of cloud computers and stored files that didn't go through (W-157)
//  7. wake agents whose answer from another agent was missed, and stop asked agents that took too long
// The whole call answers by DEADLINE_MS (maxDuration is 60): each stage, its database work included, is
// waited for only until then, the stages that are mostly database work come before the provider calls
// (computers, files), and none starts new work once the time is up. A stage not reached is named in
// `skipped`, one still going at the deadline in `late` (what it already started may still finish; all of
// it is scoped to its own task, computer or file and safe to repeat), and the next minute carries on.
export const maxDuration = 60;
const DEADLINE_MS = 45_000;

function authorized(req: Request) {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') && safeEqual(h.slice(7), env.cronSecret);
}

export const POST = route(async (req) => {
  if (!authorized(req)) throw new HttpError(401, 'Forbidden', 'forbidden');
  const until = Date.now() + DEADLINE_MS;
  const left = () => until - Date.now();
  const sql = db();
  const report = { kicked: 0, limits: 0, scheduled: 0, goals: 0, goalsPaused: 0, digests: 0, secrets: 0, expired: 0, cleaned: 0, orphaned: 0, unclaimed: 0, deleted: 0, removed: 0, guests: 0, asks: { woken: 0, stopped: 0 }, errors: [] as string[], skipped: [] as string[], late: [] as string[] };
  /** Wait for `work` at most `ms`, and never past the deadline: false if it was still going. */
  const inTime = async (work: Promise<unknown>, ms = Infinity): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const out = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), Math.max(0, Math.min(ms, left())))));
    try {
      return await Promise.race([work.then(() => true), out]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Run a stage if there is time left for it, waiting for it only until the deadline. */
  const stage = async (name: string, run: () => Promise<void>, ms?: number) => {
    if (left() <= 0) return void report.skipped.push(name);
    const work = run().catch((e: Error) => void report.errors.push(`${name}: ${e.message}`));
    if (!(await inTime(work, ms))) report.late.push(name);
  };
  /** Whether new work may still start (checked after a wait, before starting more). */
  const open = () => left() > 0;

  await stage('kick', async () => {
    const stale = await sql`
      select id from public.runs
      where runtime = 'cloud' and status in ('queued', 'running')
        and (lease_until is null or lease_until < now() - interval '20 seconds')
        and (wake_at is null or wake_at <= now())
        and updated_at < now() - interval '45 seconds'
      order by updated_at limit 20`;
    if (!open()) return;
    // A run that was just created is kicked by the API; only old ones need help. (Each kick gives up after 15 s.)
    report.kicked = stale.length;
    await Promise.allSettled(stale.map((r) => kickTick(r.id)));
  });

  await stage('limits', async () => {
    report.limits = await resumeLimitedRuns(until);
  });

  await stage('schedules', async () => {
    // Repeating schedules advance before starting. A one-off is claimed atomically with its run.
    const broken: { userId: string; name: string; reason: string }[] = [];
    const due = await sql.begin(async (tx) => {
      const rows = await dueSchedules(tx, 10);
      const ready: typeof rows = [] as unknown as typeof rows;
      for (const s of rows) {
        // A schedule whose next time can't be worked out (its time zone or expression is no longer
        // understood) is switched off and its owner told. Left as it was, it failed this whole step
        // every minute, and with it everybody's schedules.
        if (!s.cron) {
          ready.push(s);
          continue;
        }
        let next: Date;
        try {
          next = nextRunAfter(s.cron, s.timezone, new Date(s.next_run_at));
        } catch (e) {
          await tx`update public.schedules set enabled = false, next_run_at = null where id = ${s.id}`;
          broken.push({ userId: s.user_id, name: s.name, reason: (e as Error).message });
          continue;
        }
        await tx`update public.schedules set next_run_at = ${next} where id = ${s.id}`;
        ready.push(s);
      }
      return ready;
    });
    for (const b of broken) {
      report.errors.push(`schedule "${b.name}": ${b.reason}`);
      await notifyUser({ userId: b.userId, kind: 'schedule_failed', title: `Scheduled task "${b.name}" was switched off`, body: 'Wren couldn’t work out when it runs next. Open it and set its time again.', url: '/app/schedules' }).catch(() => {});
    }
    // Claimed, so started even past the deadline: not starting them would skip these occurrences.
    await Promise.allSettled(
      due.map(async (s) => {
        try {
          const r = await startTask({ userId: s.user_id, agentId: s.agent_id, text: s.prompt, trigger: 'schedule', scheduleId: s.id, scheduleName: s.name, scheduleOnce: !s.cron, scheduleRevision: s.revision });
          if (s.cron) await sql`update public.schedules set last_run_at = now(), last_session_id = ${r.sessionId} where id = ${s.id}`;
          report.scheduled++;
        } catch (e) {
          if (!s.cron) {
            if (e instanceof HttpError && e.code === 'schedule_changed') return;
            // Stop retrying a broken reminder, only if it is still the one we tried.
            const [failed] = await sql`update public.schedules set enabled = false, next_run_at = null
              where id = ${s.id} and updated_at = ${s.revision}::text::timestamptz and enabled returning id`;
            if (!failed) return;
          }
          const msg = (e as Error).message;
          report.errors.push(`${s.id}: ${msg}`);
          await notifyUser({ userId: s.user_id, kind: 'schedule_failed', title: `Scheduled task "${s.name}" didn't start`, body: msg, url: '/app/schedules' });
        }
      }),
    );
  });

  await stage('goals', async () => {
    // Goals checked in on every day or week: their task carries on with a check-in message.
    const r = await checkInGoals(until);
    report.goals = r.started;
    report.goalsPaused = r.failed;
  });

  await stage('digests', async () => {
    // Morning summaries whose hour has come.
    report.digests = await sendDigests(until);
  });

  await stage('secrets', async () => {
    // Secrets saved for a task (task.request_secret) last a day.
    const gone = await sql`delete from public.task_secrets where expires_at <= now()`;
    report.secrets = gone.count;
  });

  await stage('approvals', async () => {
    // At most 100 a minute, so the wake-ups below (which run even past the deadline) stay bounded.
    const expired = await sql`
      update public.approvals set status = 'expired'
      where id in (select id from public.approvals where status = 'pending' and expires_at < now() order by expires_at limit 100)
        and status = 'pending'
      returning run_id, session_id, user_id, title`;
    report.expired = expired.length;
    // Woken even past the deadline: no later call would find these runs again.
    await Promise.allSettled(
      expired.map(async (a) => {
        const woke = await taskTx(async (tx) => {
          await tx`select id from public.sessions where id = ${a.session_id} for no key update`;
          const [run] = await tx`update public.runs set status = 'queued' where id = ${a.run_id} and status = 'waiting' returning id`;
          if (run) await tx`update public.sessions set status = 'queued' where id = ${a.session_id}`;
          return !!run;
        });
        if (woke) await kickRun(a.run_id);
      }),
    );
  });

  await stage('unclaimed', async () => {
    report.unclaimed = await revokeUnclaimedDevices(until);
  });
  await stage('orphaned', async () => {
    report.orphaned = await endOrphanedRuns(undefined, until).catch((e: Error & { ended?: number }) => (report.errors.push(`orphaned: ${e.message}`), e.ended ?? 0));
  });
  await stage('removed', async () => {
    report.removed = await endRemovedAgentRuns(until);
  });
  await stage('asks', async () => {
    report.asks = await tidyAsks(until);
  });

  // At most 15 s here, so the deletions below still get their turn.
  await stage(
    'cleanup',
    async () => {
      const capped = Date.now() + 15_000;
      const unclean = await sql`
        select id, agent_id from public.runs
        where cleanup_pending and runtime = 'cloud' and ended_at < now() - interval '30 seconds'
        order by ended_at limit 10`;
      if (!open() || Date.now() > capped) return;
      await Promise.allSettled(unclean.map(async (r) => (await cleanUpCloudRun(r.agent_id, r.id)) && report.cleaned++));
    },
    15_000,
  );

  // Each deletion takes at most 15 s and starts only if it can end before the deadline.
  await stage('deletions', async () => {
    report.deleted = await runCleanups(10, Math.min(35_000, left()));
  });

  await stage('housekeeping', async () => {
    await sql`delete from public.device_pairings where expires_at < now() - interval '1 day'`;
    if (open()) await sql`select public.wren_mfa_cleanup()`;
    // Profiles without an account that nobody has opened for months (once an hour is plenty).
    if (open() && new Date().getMinutes() === 23) {
      const idle = await sql`select public.wren_idle_guests(200) as id`;
      for (const { id } of idle) {
        if (!open()) break;
        // Each on its own: one that can't be deleted is reported and holds nobody else up.
        try {
          const [d] = await sql`select public.wren_delete_idle_guest(${id}) as gone`;
          if (d?.gone) report.guests++;
        } catch (e) {
          report.errors.push(`guest ${id}: ${(e as Error).message}`);
        }
      }
    }
  });
  return json(report);
});
