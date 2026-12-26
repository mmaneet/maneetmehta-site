// Today at a glance, for the top of the page and the iPhone widget: the next session from the plan, and what is logged.
import { sql } from './db.js';

const NY = `at time zone 'America/New_York'`;
const total = field => `(select round(sum(substring(data->>'${field}' from '-?[0-9]+[.]?[0-9]*')::numeric)) from logged where logged.day = t.day)`;

export async function today() {
  const { rows: [row] } = await sql(`
    with t as (select (now() ${NY})::date as day),
    logged as (select (at ${NY})::date as day, at, id, kind, text, data from entries where at > now() - interval '9 days')
    select t.day, ${total('protein_g')} as protein_g, 150 as protein_goal_g, ${total('water_oz')} as water_oz, ${total('calories')} as calories,
      h.steps, h.active_kcal, h.weight_lb, h.resting_heart_rate,
      coalesce(h.sleep_hours, (select round(sum(substring(data->>'hours' from '[0-9]+[.]?[0-9]*')::numeric), 1) from logged where kind = 'sleep' and logged.day = t.day)) as sleep_hours,
      exists (select from logged where kind = 'set' and logged.day = t.day) as trained_today,
      (select nullif(count(distinct logged.day), 0) from logged where kind = 'set' and logged.day between date_trunc('week', t.day)::date and t.day) as sessions_this_week,
      (select coalesce(json_agg(json_build_object('kind', kind, 'text', text, 'data', data) order by at, id), '[]') from logged where logged.day = t.day) as entries,
      (select json_build_object('day', (at ${NY})::date, 'type', data->>'day_type') from entries where kind = 'set' and (at ${NY})::date < t.day order by at desc limit 1) as last_session,
      (select max(at) from health_sync_log where ok) as synced_at,
      (select body from notes where name = 'plan') as plan
    from t left join daily_health h on h.day = t.day`);
  // The agent keeps "so push is next" in the plan up to date. Without such a line the name is unknown.
  const { plan, ...numbers } = row;
  const next_session = /(?:^|[.,;:]|\bso\b)\s*(?:so )?([a-z][\w &+/-]{0,30}?) (?:is|comes|goes) next\b/im.exec(plan ?? '')?.[1] ?? null;
  // What the plan wants every day besides protein and water. Only a logged supplement ticks it: a goal may name it too.
  const taken = row.entries.filter(e => e.kind === 'supplement').map(e => JSON.stringify([e.text, e.data]).toLowerCase());
  const checks = (/^Daily:\s*([^.\n]+)/im.exec(plan ?? '')?.[1].split(/,\s*/) ?? []).filter(name => !/protein|water/i.test(name))
    .map(name => ({ name, done: taken.some(t => t.includes(name.toLowerCase())) }));
  return { ...numbers, next_session, workout: workout(plan ?? '', next_session), checks };
}

// The plan's paragraph for a session: "Name: first lift 10 3x8-10; second lift 20-25 3x10-12. A remark."
// Anything it cannot take apart stays in the words of the plan.
export function workout(plan, name) {
  if (!name) return { lifts: [] };
  const named = title => plan.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).find(p => p.toLowerCase().startsWith(title.toLowerCase() + ':'))?.slice(title.length + 1);
  const text = named(name) ?? named(name.split(' ').at(-1)) ?? '', remarks = [];
  const lifts = text.split(';').flatMap(part => {
    const [, before, sets, after] = /^\s*(.*?)\s*(\d+ ?[x×] ?\d+(?:-\d+)?)(.*)$/.exec(part) ?? [];
    if (!before) return [];
    const [detail, ...rest] = after.split(/\.(?:\s+|$)/);
    remarks.push(...rest.filter(Boolean));
    const [, lift, weight] = /^(.*?) ((?:about |~)?\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?)$/.exec(before) ?? [], [, bare, aside] = /^(.*?) ?\((.*)\)$/.exec(before) ?? [];
    return [{ name: lift ?? bare ?? before, weight: weight ?? null, sets: sets.replace(/ ?[x×] ?/, ' × '), detail: [aside, detail.replace(/^\W+/, '')].filter(Boolean).join('. ') || null }];
  });
  return { lifts, remark: remarks.length ? remarks.map(r => r.replace(/\.?$/, '.')).join(' ') : null };
}
