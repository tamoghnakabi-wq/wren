'use client';

import { ExternalLink } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AgentAvatar } from '@/components/agent-avatar';
import { LocalUsage } from '@/components/app/local-usage';
import { useApp } from '@/components/app/provider';
import { Card, cx, formatTokens, PageHeader, Skeleton, Tabs } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useDesktop } from '@/lib/client/desktop';
import { onAuthReset, useLive } from '@/lib/client/live';
import { sourceInfo } from '@/lib/client/sources';
import { formatUsd } from '@/lib/local-usage';
import { lookupPrice, type PriceTable } from '@/lib/model-prices';
import { dayLabel, lastDays, USAGE_DAYS } from '@/lib/usage-days';

/** What /api/usage answers: the days shown (the account's own calendar days) and the rows for them. */
interface Usage {
  days: string[];
  rows: UsageRow[];
}

/** One day × agent × source × model, summed by /api/usage. */
interface UsageRow {
  day: string;
  agent_id: string | null;
  source: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  calls: number;
}

const BILLED_BY: Record<string, string> = {
  chatgpt: 'Your ChatGPT plan',
  openai: 'OpenAI API (your key)',
  anthropic: 'Anthropic API (your key)',
  xai: 'xAI API (your key)',
  gateway: 'Vercel AI Gateway (your key)',
  platform: 'Wren credits',
  local: 'Local model (free)',
  'claude-code': 'Your Claude plan',
  codex: 'Your ChatGPT / Codex plan',
  'grok-build': 'Your Grok plan',
  opencode: 'OpenCode on your computer',
  test: 'Test model',
};

const fmtDay = dayLabel;
const VIEW_KEY = 'wren-usage-view';
const AGENT_RANGES = [7, 30, 90, 'all'] as const;
type AgentRange = (typeof AGENT_RANGES)[number];
const noSubscribe = () => () => {};
const readPlace = () => (/Windows/.test(navigator.userAgent) ? 'PC' : 'Mac');

export default function UsagePage() {
  // In the desktop app (0.1.53+) the page can also show the other AI apps' usage on this computer.
  const bridge = useDesktop();
  // Stable, so the view reads once when it opens (the bridge's functions don't need `this`).
  const local = useMemo(() => (bridge?.localUsage ? { localUsage: bridge.localUsage, planLimits: bridge.planLimits } : null), [bridge]);
  const place = useSyncExternalStore(noSubscribe, readPlace, () => 'Mac');
  const [picked, setPicked] = useState<'agents' | 'local' | null>(null);
  const view = local ? (picked ?? remembered()) : 'agents';
  const pick = (v: 'agents' | 'local') => {
    setPicked(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* remembered for this visit only */
    }
  };
  return (
    <div>
      <PageHeader
        title="Usage"
        subtitle={
          view === 'local'
            ? `Every AI app on this ${place}, read from the logs each one keeps. It stays on this ${place}.`
            : 'Model usage by your agents. Each provider bills you directly; Wren adds nothing on top.'
        }
      />
      {local && (
        <Tabs
          className="mb-5"
          value={view}
          onChange={pick}
          items={[
            { value: 'agents', label: 'Your agents' },
            { value: 'local', label: `This ${place}` },
          ]}
        />
      )}
      {view === 'local' && local ? <LocalUsage bridge={local} place={place} /> : <AgentUsage />}
    </div>
  );
}

function remembered(): 'agents' | 'local' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'local' ? 'local' : 'agents';
  } catch {
    return 'agents';
  }
}

/** Your agents' model usage, from Wren's own records. */
/** The last totals this window read, so Usage opened again shows them at once while it asks again. */
let lastUsage: { key: string; usage: Usage } | null = null;
let cachedPrices: PriceTable | null = null;
let usageResetWired = false;

function AgentUsage() {
  const { userId, agentById } = useApp();
  const [range, setRange] = useState<AgentRange>(30);
  const [prices, setPrices] = useState<PriceTable | null>(() => cachedPrices);
  useEffect(() => {
    if (usageResetWired) return;
    usageResetWired = true;
    onAuthReset(() => {
      lastUsage = null;
    });
  }, []);
  useEffect(() => {
    if (cachedPrices) return;
    let live = true;
    fetch('/api/usage/prices')
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { models?: PriceTable } | null) => {
        if (!live || !j?.models) return;
        cachedPrices = j.models;
        setPrices(j.models);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  // The newest usage row (live) only tells us when to re-fetch the totals.
  const latest = useLive<{ id: string }>({ table: 'usage_records', select: 'id,created_at', eq: { user_id: userId }, order: { column: 'created_at' }, limit: 1, realtimeFilter: { column: 'user_id', value: userId } });
  const cacheKey = `${userId}:${range}`;
  const [usage, setUsage] = useState<{ key: string; data: Usage } | null>(() => (lastUsage?.key === cacheKey ? { key: cacheKey, data: lastUsage.usage } : null));
  const changeKey = latest.rows.map((r) => r.id).join();
  useEffect(() => {
    if (latest.loading) return;
    let live = true;
    api<Usage>(`/api/usage?days=${range}`)
      .then((r) => {
        if (!live) return;
        lastUsage = { key: cacheKey, usage: r };
        setUsage({ key: cacheKey, data: r });
      })
      // Nothing to show, but the chart still has its days (this browser's own, as the server didn't say).
      .catch(() => live && setUsage((cur) => (cur?.key === cacheKey ? cur : { key: cacheKey, data: { days: lastDays(typeof range === 'number' ? range : USAGE_DAYS), rows: [] } })));
    return () => {
      live = false;
    };
  }, [changeKey, latest.loading, userId, range, cacheKey]);
  const activeUsage = usage?.key === cacheKey ? usage.data : null;
  const recent = activeUsage?.rows ?? null;
  const rows = { loading: activeUsage === null };

  // The server's days: the account's calendar days, the last one its today.
  const byDay = useMemo(() => {
    const m = new Map<string, number>((activeUsage?.days ?? []).map((d) => [d, 0]));
    for (const r of activeUsage?.rows ?? []) {
      const k = r.day;
      if (m.has(k)) m.set(k, m.get(k)! + r.input_tokens + r.output_tokens);
    }
    return [...m.entries()];
  }, [activeUsage]);
  const peak = byDay.reduce((p, d) => (d[1] > p[1] ? d : p), ['', 0] as [string, number]);
  const max = Math.max(1, ...byDay.map(([, v]) => v));
  const rowCost = (r: UsageRow): number | null => {
    if (r.source === 'local' || r.source === 'test') return 0;
    if (!prices) return null;
    const p = lookupPrice(prices, r.model);
    if (!p) return null;
    const uncached = Math.max(0, r.input_tokens - r.cached_tokens);
    return uncached * p.i + r.cached_tokens * p.cr + r.output_tokens * p.o;
  };
  const group = (key: (r: UsageRow) => string) => {
    const m = new Map<string, { input: number; output: number; cached: number; calls: number; cost: number; priced: boolean }>();
    for (const r of recent ?? []) {
      const k = key(r);
      const cur = m.get(k) ?? { input: 0, output: 0, cached: 0, calls: 0, cost: 0, priced: false };
      cur.input += r.input_tokens;
      cur.output += r.output_tokens;
      cur.cached += r.cached_tokens;
      cur.calls += r.calls;
      const c = rowCost(r);
      if (c !== null) {
        cur.cost += c;
        cur.priced = true;
      }
      m.set(k, cur);
    }
    return [...m.entries()].sort((a, b) => b[1].input + b[1].output - (a[1].input + a[1].output));
  };
  const list = recent ?? [];
  const total = list.reduce((n, r) => n + r.input_tokens + r.output_tokens, 0);
  const estCost = useMemo(() => {
    let sum = 0;
    let priced = false;
    for (const r of list) {
      const c = rowCost(r);
      if (c !== null) {
        sum += c;
        priced = true;
      }
    }
    return priced ? sum : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, prices]);

  const rangeBar = (
    <div className="mb-4 flex items-center justify-between gap-3">
      <div className="inline-flex rounded-full border border-border bg-surface p-0.5" role="group" aria-label="Time range">
        {AGENT_RANGES.map((r) => (
          <button
            key={String(r)}
            type="button"
            aria-pressed={range === r}
            onClick={() => setRange(r)}
            className={cx('rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors', range === r ? 'bg-primary text-primary-fg' : 'text-muted hover:text-text')}
          >
            {r === 'all' ? 'All time' : `${r}d`}
          </button>
        ))}
      </div>
    </div>
  );

  if (rows.loading)
    return (
      <div aria-busy="true">
        {rangeBar}
        <div className="grid grid-cols-2 gap-2.5 wide:grid-cols-4 wide:gap-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-20 rounded-2xl sm:h-24" />
          ))}
        </div>
        <Skeleton className="mt-4 h-52 rounded-2xl" />
      </div>
    );
  return (
    <div>
      {rangeBar}
      <div className="grid grid-cols-2 gap-2.5 wide:grid-cols-4 wide:gap-4">
        <Stat label="Tokens" value={formatTokens(total)} />
        <Stat label="Model calls" value={String(list.reduce((n, r) => n + r.calls, 0))} />
        <Stat label="Cached input" value={formatTokens(list.reduce((n, r) => n + r.cached_tokens, 0))} />
        <Stat label="Est. API value" value={estCost !== null ? formatUsd(estCost) : '—'} />
      </div>

      <Card className="mt-4 p-5">
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <p className="text-sm font-medium">Daily tokens</p>
          {peak[1] > 0 && <p className="text-[12px] text-faint">Busiest: {fmtDay(peak[0])} · {formatTokens(peak[1])}</p>}
        </div>
        <div
          className="flex h-32 items-end gap-[3px]"
          role="img"
          aria-label={`Tokens per day over ${range === 'all' ? 'all time' : `the last ${byDay.length} days`}. Total ${formatTokens(byDay.reduce((n, [, v]) => n + v, 0))}${peak[1] ? `, busiest day ${fmtDay(peak[0])} with ${formatTokens(peak[1])}` : ''}.`}
        >
          {byDay.map(([d, v]) => (
            <div key={d} className="group relative flex-1">
              <div className="w-full rounded-t-[3px] bg-brand/80 transition group-hover:bg-brand" style={{ height: `${Math.max(v ? 3 : 1, (v / max) * 120)}px`, opacity: v ? 1 : 0.25 }} />
              <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 rounded-md bg-primary px-2 py-1 text-[11px] whitespace-nowrap text-primary-fg group-hover:block">
                {fmtDay(d)}: {formatTokens(v)}
              </span>
            </div>
          ))}
        </div>
        {byDay.length > 0 && (
          <div className="mt-2 flex justify-between text-[11px] text-faint tabular-nums" aria-hidden>
            <span>{fmtDay(byDay[0][0])}</span>
            <span>Today</span>
          </div>
        )}
      </Card>

      <div className="mt-4 grid gap-4 wide:grid-cols-2">
        <Card className={cx('p-5', !list.length && 'wide:col-span-2')}>
          <p className="mb-3 text-sm font-medium">By how it’s paid</p>
          <ul className="space-y-2.5">
            {group((r) => r.source).map(([k, v]) => (
              <li key={k} className="flex items-center justify-between text-sm">
                <span>
                  {BILLED_BY[k] ?? sourceInfo(k)?.label ?? k}
                  {k === 'chatgpt' && (
                    <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="ml-2 inline-flex items-center gap-0.5 text-[12px] text-muted underline">
                      Manage usage <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </span>
                <span className="text-muted tabular-nums">
                  {formatTokens(v.input + v.output)}
                  {v.priced && v.cost > 0 ? ` · ${formatUsd(v.cost)}` : ''}
                </span>
              </li>
            ))}
            {!list.length && <li className="text-sm text-muted">No usage in this range yet.</li>}
          </ul>
        </Card>
        {list.length > 0 && (
          <Card className="p-5">
            <p className="mb-3 text-sm font-medium">By agent</p>
            <ul className="space-y-2.5">
              {group((r) => r.agent_id ?? '').map(([k, v]) => {
                const a = agentById(k);
                return (
                  <li key={k} className="flex items-center gap-2 text-sm">
                    <AgentAvatar icon={a?.icon} color={a?.color} size={22} still />
                    <span className="flex-1 truncate">{a?.name ?? 'Deleted agent'}</span>
                    <span className="text-muted tabular-nums">
                      {formatTokens(v.input + v.output)}
                      {v.priced && v.cost > 0 ? ` · ${formatUsd(v.cost)}` : ''}
                    </span>
                  </li>
                );
              })}
            </ul>
          </Card>
        )}
        {list.length > 0 && (
          <Card className="p-5 wide:col-span-2">
            <p className="mb-3 text-sm font-medium">By model</p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[12px] text-faint">
                    <th className="pb-2 font-medium">Model</th>
                    <th className="pb-2 text-right font-medium">Calls</th>
                    <th className="pb-2 text-right font-medium">Input</th>
                    <th className="pb-2 text-right font-medium">Output</th>
                    <th className="pb-2 text-right font-medium">Est. API</th>
                  </tr>
                </thead>
                <tbody>
                  {group((r) => r.model).map(([k, v]) => (
                    <tr key={k} className="border-t border-border">
                      <td className="py-2 font-mono text-[12.5px]">{k}</td>
                      <td className="py-2 text-right tabular-nums">{v.calls}</td>
                      <td className="py-2 text-right tabular-nums">{formatTokens(v.input)}</td>
                      <td className="py-2 text-right tabular-nums">{formatTokens(v.output)}</td>
                      <td className="py-2 text-right text-muted tabular-nums">{v.priced ? formatUsd(v.cost) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-[12px] text-faint">Estimated API values are for reference (subscriptions are billed by your plan). Grok Build runs report usage in xAI’s own app; their token counts aren’t visible to Wren.</p>
          </Card>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <Card className="flex flex-col justify-between p-3.5 sm:p-5">
      <p className="text-[12px] leading-snug text-muted sm:text-[13px]">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums sm:text-2xl">{value}</p>
    </Card>
  );
}
