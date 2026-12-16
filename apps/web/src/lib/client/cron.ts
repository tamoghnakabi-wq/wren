// Client-side helpers for schedules (friendly presets <-> cron).

export function describeCronClient(cron: string): string {
  const [m, h, dom, mon, dow] = cron.split(/\s+/);
  const time = /^\d+$/.test(h) && /^\d+$/.test(m) ? fmtTime(Number(h), Number(m)) : null;
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  if (time && dom === '*' && mon === '*') {
    if (dow === '*') return `Every day at ${time}`;
    if (dow === '1-5') return `Weekdays at ${time}`;
    if (dow === '0,6' || dow === '6,0' || dow === '6,7' || dow === '7,6') return `Weekends at ${time}`;
    if (/^[0-7]$/.test(dow)) return `Every ${days[Number(dow) % 7]} at ${time}`;
  }
  if (time && /^\d+$/.test(dom) && mon === '*' && dow === '*') return `Monthly on day ${dom} at ${time}`;
  if (m === '0' && h?.startsWith('*/')) return `Every ${h.slice(2)} hours`;
  if (h === '*' && /^\d+$/.test(m)) return `Every hour`;
  return cron;
}

function fmtTime(h: number, m: number) {
  const d = new Date(2000, 0, 1, h, m);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export type Preset = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'every-6h' | 'custom';

export function presetToCron(p: Preset, time: string, weekday: number, dayOfMonth: number, custom: string): string {
  const [hh, mm] = time.split(':').map((x) => Number(x) || 0);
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
