// Calendar rules use the configured wall clock. Gaps are skipped and the first repeated time wins.
const MINUTE = 60_000;
const DAY = 86_400_000;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const ISO = /^(\d{4})-?(\d{2})-?(\d{2})(?:[Tt ](\d{2})(?::?(\d{2}))?(?::?(\d{2}))?(?:[.,](\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

interface ScheduleRule {
  kind?: string;
  timezone?: string;
  time?: string;
  days?: number[];
  minutes?: number;
  at?: unknown;
}

export function stamp(value: number | string | Date): string {
  return new Date(value).toISOString().replace(/Z$/, '+00:00');
}

function civilDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function parseTime(value: unknown): number | null {
  const match = ISO.exec(String(value ?? ''));
  if (!match) throw new Error('执行时间格式不正确');
  const year = Number(match[1] ?? 0);
  const month = Number(match[2] ?? 0);
  const day = Number(match[3] ?? 0);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const date = civilDate(year, month, day);
  if (year < 1 || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new Error('执行时间格式不正确');
  }
  if (!match[8]) return null;
  if (!match[4]) throw new Error('执行时间格式不正确');
  const fraction = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  date.setUTCHours(hour, minute, second, fraction);
  if (match[8] === 'Z') return date.getTime();
  const offset = match[8].replace(':', '');
  const hours = Number(offset.slice(1, 3));
  const minutePart = Number(offset.slice(3));
  if (hours > 23 || minutePart > 59) throw new Error('执行时间格式不正确');
  const minutes = hours * 60 + minutePart;
  return date.getTime() - (offset[0] === '-' ? -minutes : minutes) * MINUTE;
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  } catch {
    throw new Error('时区不正确');
  }
}

function calendarDue(rule: ScheduleRule, now: number): number {
  const zone = formatter(rule.timezone || 'Asia/Shanghai');
  if (typeof rule.time !== 'string' || !CLOCK.test(rule.time)) throw new Error('时间需要写成 HH:mm');
  const days = rule.kind === 'weekly' ? rule.days : [0, 1, 2, 3, 4, 5, 6];
  if (!Array.isArray(days) || !days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error('每周任务至少选择一天');
  }
  const wallTime = (instant: number): number => {
    const local = Object.fromEntries(zone.formatToParts(instant).map(({ type, value }) => [type, Number(value)])) as Record<string, number>;
    const date = civilDate(local.year ?? 0, local.month ?? 1, local.day ?? 1);
    return date.setUTCHours(local.hour ?? 0, local.minute ?? 0, local.second ?? 0);
  };
  const [hours = 0, minutes = 0] = rule.time.split(':').map(Number);
  const today = Math.floor(wallTime(now) / DAY) * DAY;
  for (let day = today; day <= today + 14 * DAY; day += DAY) {
    if (!days.includes((new Date(day).getUTCDay() + 6) % 7)) continue;
    const target = day + (hours * 60 + minutes) * MINUTE;
    const candidates = [target - DAY, target + DAY].map((sample) => target - (wallTime(sample) - sample));
    const first = Math.min(...candidates.filter((candidate) => wallTime(candidate) === target));
    if (Number.isFinite(first) && first > now) return first;
  }
  throw new Error('无法计算下一次执行时间');
}

export function nextDue(rule: ScheduleRule, now = Date.now(), previous: number | null = now): number {
  if (rule.kind === 'interval') {
    const mins = rule.minutes;
    if (typeof mins !== 'number' || !Number.isSafeInteger(mins) || mins < 1) throw new Error('间隔需要是正整数分钟');
    const step = mins * MINUTE;
    const anchor = previous ?? now;
    return anchor + Math.max(1, Math.floor((now - anchor) / step) + 1) * step;
  }
  if (rule.kind === 'at') {
    const instant = parseTime(rule.at);
    if (instant === null || instant <= now) throw new Error('一次性任务需要一个将来的时间');
    return instant;
  }
  if (rule.kind === 'daily' || rule.kind === 'weekly') return calendarDue(rule, now);
  throw new Error('不支持的执行规则');
}

export function describeRule(rule: ScheduleRule): string {
  if (rule.kind === 'interval') return `每 ${rule.minutes} 分钟`;
  if (rule.kind === 'daily') return `每天 ${rule.time}`;
  if (rule.kind !== 'weekly') return '仅一次';
  const days = [...(rule.days ?? [])].sort((a, b) => a - b);
  const label = days.join(',') === '0,1,2,3,4' ? '工作日' : days.map((day) => DAYS[day]).join('、');
  return `每周${label === '工作日' ? '' : ' '}${label} ${rule.time}`;
}
