// Two endpoints for the iPhone, each with its own token: the widget reads today's numbers,
// the Apple Health shortcut writes to health_metrics. Neither token opens anything else.
import { same } from './auth.js';
import { rows, sql } from './db.js';

export const hasToken = (req, name) => {
  const token = process.env[name], given = (req.get('authorization') || '').replace(/^\s*bearer\s+/i, '').trim();
  return Boolean(token && given) && same(given, token);
};

const NY = `at time zone 'America/New_York'`;
export async function widget(req, res) {
  if (!hasToken(req, 'WIDGET_TOKEN')) return res.status(401).json({ error: 'wrong or missing token' });
  const { rows: [today] } = await sql(`
    with t as (select (now() ${NY})::date as day),
    logged as (select (at ${NY})::date as day, kind, data from entries where at > now() - interval '9 days')
    select t.day,
      (select round(sum(substring(data->>'protein_g' from '-?[0-9]+[.]?[0-9]*')::numeric)) from logged where logged.day = t.day) as protein_g,
      150 as protein_goal_g,
      (select round(sum(substring(data->>'water_oz' from '-?[0-9]+[.]?[0-9]*')::numeric)) from logged where logged.day = t.day) as water_oz,
      (select steps from daily_health where daily_health.day = t.day) as steps,
      exists (select from logged where kind = 'set' and logged.day = t.day) as trained_today,
      (select nullif(count(distinct logged.day), 0) from logged where kind = 'set' and logged.day between date_trunc('week', t.day)::date and t.day) as sessions_this_week,
      (select body from notes where name = 'plan') as plan
    from t`);
  // The agent keeps "so push is next" in the plan up to date. Without such a line the name is unknown.
  const { plan, ...numbers } = today;
  const next = /(?:^|[.,;:]|\bso\b)\s*(?:so )?([a-z][\w &+/-]{0,30}?) (?:is|comes|goes) next\b/im.exec(plan ?? '')?.[1] ?? null;
  res.json({ ...numbers, next_session: next, at: new Date() });
}

// Apple Health. The shortcut sends plain text: a metric's name on its own line, then its values,
// then their start dates, end dates and sources, one per line. That is what Shortcuts writes
// when a variable holding many samples is dropped into a Text action, so it needs no loop.
const METRICS = [
  { metric: 'steps', name: /^steps?( count)?$/, unit: 'count', daily: true },
  { metric: 'active_energy', name: /^(active )?(energy|calories)( burned)?$/, unit: 'kcal', daily: true },
  { metric: 'resting_heart_rate', name: /^resting( heart rate)?$/, unit: 'bpm' }, // not a daily total: Shortcuts may add grouped readings up
  { metric: 'weight', name: /^(body )?(weight|mass)$/, unit: 'lb' },
  { metric: 'sleep', name: /^sleep( analysis)?$/, unit: 'min' },
];
const STAGES = [['core', /^(asleep\W*)?(core|light)\b/i], ['deep', /^(asleep\W*)?deep\b/i], ['rem', /^(asleep\W*)?rem\b/i], ['awake', /^awake\b/i], ['in_bed', /^in ?bed\b/i], ['asleep', /^asleep\b/i]];
const stage = line => STAGES.find(([, pattern]) => pattern.test(line))?.[0];
const number = line => /^-?[\d,]*\.?\d+(e-?\d+)?\s*(count|steps|lbs?|pounds|kgs?|k?cal|bpm|count\/min)?$/i.test(line) ? parseFloat(line.replaceAll(',', '')) : undefined;
// ISO 8601, or the way an iPhone set to English writes a date. Without an offset it is New York time.
function when(line) {
  const iso = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?)(?:\.\d+)?\s*(Z|[+-]\d\d:?\d\d)?)?$/.exec(line);
  if (iso) return { day: iso[1], at: `${iso[1]} ${iso[2] ?? '00:00'} ${iso[3] ?? 'America/New_York'}` };
  if (!/^([a-z]{3,9}\.?,? )?([a-z]{3,9}\.? \d|\d{1,2}\/\d|\d{1,2} [a-z]{3})/i.test(line)) return;
  const wall = new Date(line.replace(/ at |,/g, ' ') + ' UTC');
  if (!(wall.getUTCFullYear() > 2010)) return;
  const [day, time] = wall.toISOString().split('T');
  return { day, at: `${day} ${time.slice(0, 8)} America/New_York` };
}

const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'medium' }); // 2026-12-26 00:19:28
const nyDay = ms => clock.format(ms).slice(0, 10);
// The moment a New York clock shows this day and time.
const nyClock = (day, time = '00:00') => ['-04:00', '-05:00'].map(offset => Date.parse(`${day}T${time}${offset}`)).find(ms => clock.format(ms).startsWith(`${day} ${time}`)) ?? NaN;
const moment = at => at.endsWith('America/New_York') ? nyClock(...at.split(' ')) : Date.parse(at.replace(' ', 'T').replace(' ', ''));

// A phone and a watch both count the same walk. Like the Health app: where they overlap in time only one counts,
// the watch before the phone before any other app, and the rest adds up. Returns one total per New York day.
const rank = source => /watch/i.test(source) ? 0 : /iphone/i.test(source) ? 1 : 2;
function dailyTotals(samples) {
  const days = {};
  let covered = [];
  const sources = [...Map.groupBy(samples, s => s.source)].sort(([a, x], [b, y]) => rank(a) - rank(b) || y.length - x.length || a.localeCompare(b));
  for (const [source, list] of sources) {
    for (const { from, to, value } of list) {
      const midnight = nyDay(from) === nyDay(to) ? from : nyClock(nyDay(to));
      for (const [a, b] of from < midnight && midnight < to ? [[from, midnight], [midnight, to]] : [[from, to]]) {
        const day = days[nyDay(a)] ??= { value: 0, sources: {} }, part = to > from ? value * (b - a) / (to - from) : value;
        const taken = covered.reduce((t, [x, y]) => t + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);
        const share = b > a ? 1 - taken / (b - a) : covered.some(([x, y]) => x <= a && a < y) ? 0 : 1;
        day.value += part * share;
        day.sources[source] = (day.sources[source] ?? 0) + part;
      }
    }
    covered = [...covered, ...list.map(s => [s.from, s.to])].sort((x, y) => x[0] - y[0]).reduce((all, [a, b]) => {
      if (all.length && a <= all.at(-1)[1]) all.at(-1)[1] = Math.max(all.at(-1)[1], b); else all.push([a, b]);
      return all;
    }, []);
  }
  return days;
}

export function parseHealth(body) {
  try { // JSON works too: {"steps": "8000\n9000\n2026-12-24\n2026-12-25"}
    const json = JSON.parse(body);
    if (json?.constructor === Object) body = Object.entries(json).map(([k, v]) => `${k}\n${[v].flat().join('\n')}`).join('\n');
  } catch {}
  const sections = new Map(), found = new Map(), problems = [], empty = [];
  let section;
  for (const raw of String(body ?? '').split(/\r?\n|\r/)) {
    const line = raw.replace(/[\u202f\u00a0]/g, ' ').trim(), name = line.toLowerCase().replaceAll('_', ' ').replace(/\s*:$/, '');
    const metric = METRICS.find(m => m.name.test(name));
    if (metric) sections.set(metric, section = sections.get(metric) ?? []);
    else if (line) section?.push(line);
  }
  for (const [{ metric, unit, daily }, lines] of sections) {
    const values = [], dates = [], others = [];
    for (const line of lines) {
      const value = metric === 'sleep' ? stage(line) : number(line), date = value === undefined && when(line);
      value !== undefined ? values.push({ value, line }) : date ? dates.push({ ...date, line }) : others.push(line);
    }
    const n = values.length, ends = dates.length === 2 * n;
    if (!lines.length) { empty.push(metric); continue }
    if (!n || (dates.length !== n && !ends)) { problems.push(`${metric}: ${n} values but ${dates.length} dates I could read`); continue }
    if (metric === 'sleep' && !ends) { problems.push('sleep: needs the End Date as well as the Start Date'); continue }
    if (daily && (!ends || others.length !== n)) { problems.push(`${metric}: this shortcut sends totals that count a phone and a watch twice. Install the newer one.`); continue }
    const kg = metric === 'weight' && lines.some(line => /\bkgs?$/i.test(line));
    let samples = values.map(({ value, line }, i) => {
      const start = dates[i], end = ends ? dates[n + i] : start, source = others.length === n ? others[i] : null;
      const raw = { value: line, start: start.line, ...(ends && { end: end.line }) };
      if (metric === 'sleep') return { metric: `sleep_${value}`, start_at: start.at, end_at: end.at, value: Math.round((new Date(end.at.replace('America/New_York', 'Z')) - new Date(start.at.replace('America/New_York', 'Z'))) / 6000) / 10, unit, source, raw };
      if (daily) return { from: moment(start.at), to: moment(end.at), value, source };
      return { metric, start_at: start.at, end_at: end.at, value: kg ? Math.round(value * 22.0462) / 10 : value, unit, source, raw };
    });
    if (daily) {
      const totals = dailyTotals(samples), days = Object.keys(totals).sort();
      // "In the last 4 days" starts at this time of day, so the oldest day is cut short: its total would be too low.
      if (days[0] < nyDay(Date.now())) days.shift();
      samples = days.map(day => ({
        metric, start_at: `${day} America/New_York`, end_at: `${new Date(Date.parse(day) + 864e5).toISOString().slice(0, 10)} America/New_York`,
        value: Math.round(totals[day].value * 10) / 10, unit, raw: totals[day].sources,
      })).filter(s => s.value > 0); // an empty day is unknown, not zero
    } else if (metric === 'sleep') samples = samples.filter(s => s.value > 0);
    if (samples.length) found.set(metric, samples); else empty.push(metric);
  }
  return { found, problems, empty };
}

export const logSync = (ok, detail) => sql(`with old as (delete from health_sync_log where at < now() - interval '60 days') insert into health_sync_log (ok, detail) values ($1, $2)`, [ok, detail]);

export async function receiveHealth(req, res) {
  const { found, problems, empty } = parseHealth(req.body), saved = [];
  for (const [metric, samples] of found) {
    try {
      // The same sample updates its row. Then anything older inside the resent stretch goes: Health no longer has it.
      const now = new Date(), unique = [...new Map(samples.map(s => [`${s.metric} ${s.start_at} ${s.source}`, s])).values()];
      await sql(`
        insert into health_metrics (metric, start_at, end_at, value, unit, source, raw, synced_at)
        select metric, start_at, end_at, value, unit, source, raw, $2
        from jsonb_to_recordset($1) as x(metric text, start_at timestamptz, end_at timestamptz, value numeric, unit text, source text, raw jsonb)
        on conflict (metric, start_at, source) do update set end_at = excluded.end_at, value = excluded.value, unit = excluded.unit, raw = excluded.raw, synced_at = excluded.synced_at`,
      [JSON.stringify(unique), now]);
      await sql(`
        delete from health_metrics where starts_with(metric, $1) and synced_at < $2 and start_at between
          (select min(start_at) from health_metrics where starts_with(metric, $1) and synced_at = $2) and
          (select max(start_at) from health_metrics where starts_with(metric, $1) and synced_at = $2)`, [metric, now]);
      saved.push(`${metric} ${unique.length}`);
    } catch (e) { problems.push(`${metric}: ${e.message}`) }
  }
  const text = [
    saved.length ? `Saved ${saved.join(', ')}.` : problems.length ? 'Nothing saved.' : 'The token is right, but no health data arrived. Check that Shortcuts may read Health and that the phone was unlocked.',
    saved.length && empty.length ? `Nothing sent for ${empty.join(', ')}.` : '', ...problems,
  ].filter(Boolean).join(' ');
  await logSync(saved.length > 0, text);
  res.status(saved.length ? 200 : 400).type('text').send(text);
}

export const lastWeek = () => rows(`select * from daily_health where day > (now() ${NY})::date - 7 order by day`);
export const lastSync = () => rows('select max(at) as at from health_sync_log where ok').then(r => r.error ? r : r[0].at);
