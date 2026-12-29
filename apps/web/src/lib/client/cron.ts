// Client-side helpers for schedules (friendly presets <-> cron).

/** When something starts next, on this device's clock: "Wed 06:56" within the week, else with its date. */
export function nextLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const soon = d.getTime() - now < 6 * 86_400_000;
  const year = d.getFullYear() !== new Date(now).getFullYear() && !soon;
  return d.toLocaleString(undefined, { weekday: 'short', ...(!soon && { day: 'numeric', month: 'short' }), ...(year && { year: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}

export function describeCronClient(cron: string): string {
  const [m, h, dom, mon, dow] = cron.split(/\s+/);
  const time = /^\d+$/.test(h) && /^\d+$/.test(m) ? fmtTime(Number(h), Number(m)) : null;
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // The days it runs, as words ('' for every day), or null when they aren't simply days of the week.
  const on =
    dom !== '*' || mon !== '*' ? null
    : dow === '*' ? ''
    : dow === '1-5' ? 'weekdays'
    : /^(0,6|6,0|6,7|7,6)$/.test(dow) ? 'weekends'
    : /^[0-7]$/.test(dow) ? days[Number(dow) % 7]!
    : null;
  if (time && on !== null) return `${on === '' ? 'Every day' : /^w/.test(on) ? on[0]!.toUpperCase() + on.slice(1) : `Every ${on}`} at ${time}`;
  if (time && /^\d+$/.test(dom) && mon === '*' && dow === '*') return `Monthly on day ${dom} at ${time}`;
  const often = m === '0' && /^\*\/([2-9]|\d\d+)$/.test(h ?? '') ? `Every ${h!.slice(2)} hours` : (h === '*' || h === '*/1') && /^\d+$/.test(m) ? 'Every hour' : null;
  if (often && on !== null) return on === '' ? often : `${often}, ${/^w/.test(on) ? on : `${on}s`} only`;
  return cron;
}

function fmtTime(h: number, m: number) {
  const d = new Date(2000, 0, 1, h, m);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export type Preset = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'every-6h' | 'custom';

export function presetToCron(p: Preset, time: string, weekday: number, dayOfMonth: number, custom: string): string {
  const [hh = 0, mm = 0] = time.split(':').map((x) => Number(x) || 0);
  switch (p) {
    case 'daily':
      return `${mm} ${hh} * * *`;
    case 'weekdays':
      return `${mm} ${hh} * * 1-5`;
    case 'weekly':
      return `${mm} ${hh} * * ${weekday}`;
    case 'monthly':
      return `${mm} ${hh} ${dayOfMonth} * *`;
    case 'hourly':
      return `0 * * * *`;
    case 'every-6h':
      return `0 */6 * * *`;
    default:
      return custom;
  }
}

/** Recognize standard presets from a saved 5-field cron expression when editing a schedule. */
export function cronToPreset(cron: string | null | undefined): { preset: Preset; time: string; weekday: number; dom: number } {
  const fallback = { preset: 'custom' as Preset, time: '08:00', weekday: 1, dom: 1 };
  if (!cron) return { preset: 'weekdays', time: '08:00', weekday: 1, dom: 1 };
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return fallback;
  const [m, h, dom, mon, dow] = parts;
  if (m === '0' && h === '*' && dom === '*' && mon === '*' && dow === '*') return { ...fallback, preset: 'hourly' };
  if (m === '0' && h === '*/6' && dom === '*' && mon === '*' && dow === '*') return { ...fallback, preset: 'every-6h' };
  if (/^\d{1,2}$/.test(m) && /^\d{1,2}$/.test(h)) {
    const mm = Number(m);
    const hh = Number(h);
    if (mm < 60 && hh < 24) {
      const time = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      if (dom === '*' && mon === '*') {
        if (dow === '*') return { preset: 'daily', time, weekday: 1, dom: 1 };
        if (dow === '1-5') return { preset: 'weekdays', time, weekday: 1, dom: 1 };
        if (/^[0-7]$/.test(dow)) return { preset: 'weekly', time, weekday: Number(dow) % 7, dom: 1 };
      }
      if (/^\d{1,2}$/.test(dom) && mon === '*' && dow === '*') {
        const d = Number(dom);
        if (d >= 1 && d <= 28) return { preset: 'monthly', time, weekday: 1, dom: d };
      }
    }
  }
  return fallback;
}
