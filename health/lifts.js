// The body map: recovery by muscle, every lift's history, and a replay of it all. body3d.js draws the body.
// Reads set entries (exercise, reps, weight_lbs) and the exercises table, which says what each lift works.
const LEVELS = [['Super sore', 'today'], ['Medium sore', '1 day ago'], ['Light sore', '2 days ago'], ['Almost ready', '3 days ago'], ['Ready', '4+ days ago']];
const UNTRACKED = 5;
const EVERY_MUSCLE = ['chest', 'front delts', 'side delts', 'rear delts', 'traps', 'upper back', 'lats', 'lower back', 'biceps', 'triceps', 'forearms', 'abs', 'obliques', 'serratus', 'glutes', 'quads', 'hamstrings', 'adductors', 'calves', 'shins'];
const lift = { sets: [], works: {}, days: [], asOf: null, pin: null, hover: null, metric: 'top', playing: 0 };

const svg = (tag, attrs = {}, ...children) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in attrs) e.setAttribute(k, attrs[k]); e.append(...children); return e };
const button = (className, onclick, ...children) => el('button', { type: 'button', className, onclick }, ...children);
const iso = d => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const gap = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5);
const plus = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const ago = n => n === 0 ? 'today' : n === 1 ? 'yesterday' : n < 14 ? `${n} days ago` : n < 60 ? `${Math.round(n / 7)} weeks ago` : `${Math.round(n / 30.4)} months ago`;
const longDay = d => day(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cap = s => s[0].toUpperCase() + s.slice(1);
const short = name => name.replace(/ \((.*)\)$/, '');
const kitOf = name => /\((.*)\)$/.exec(name)?.[1] || '';

function prepare({ sets, exercises }) {
  const known = Object.fromEntries((exercises.error ? [] : exercises).map(e => [e.name.toLowerCase(), e.muscles || {}]));
  lift.sets = sets.filter(s => s.data.exercise && +s.data.reps > 0).map(({ id, at, data }) => ({
    id, name: String(data.exercise), day: isDate(data.date) ? data.date.slice(0, 10) : iso(new Date(at)), reps: +data.reps, lbs: +data.weight_lbs || 0,
    type: data.day_type, side: data.side, place: data.location, other: data.flag === 'different_equipment', note: data.note,
  })).sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);
  lift.works = Object.fromEntries(lift.sets.map(s => [s.name, known[s.name.toLowerCase()] || {}]));
  lift.days = [...Map.groupBy(lift.sets, s => s.day)];
  lift.asOf = iso(new Date());
}
const seen = () => lift.sets.filter(s => s.day <= lift.asOf);

// Days since each muscle was worked. A lift that only helps counts as one step less sore.
function recovery() {
  const state = {};
  for (const s of seen()) for (const [muscle, share] of Object.entries(lift.works[s.name])) {
    const days = gap(s.day, lift.asOf), level = Math.min(4, days + (share < 1 ? 1 : 0));
    if (!state[muscle] || level < state[muscle].level || (level === state[muscle].level && days < state[muscle].days)) state[muscle] = { level, days, direct: share >= 1 };
  }
  return state;
}
const heavier = (a, b) => b.lbs - a.lbs || b.reps - a.reps;
const oneRep = s => s.reps === 1 ? s.lbs : s.lbs * (1 + s.reps / 30);
function sessions(name) {
  return [...Map.groupBy(seen().filter(s => s.name === name), s => s.day)].map(([day, sets]) => ({
    day, sets, best: [...sets].sort(heavier)[0], other: sets.some(s => s.other), place: sets[0].place,
    top: Math.max(...sets.map(s => s.lbs)), max: Math.round(Math.max(...sets.map(oneRep))), volume: Math.round(sets.reduce((t, s) => t + s.lbs * s.reps, 0)),
  }));
}
const setText = s => `${s.lbs} × ${s.reps}`;
// Bests skip sessions marked as different equipment, unless there is nothing else.
const bestOf = list => { const own = list.filter(s => !s.other); return (own.length ? own : list).map(s => s.best).sort(heavier)[0] };
const mains = name => Object.keys(lift.works[name]).filter(m => lift.works[name][m] >= 1);
const liftsFor = muscle => Object.keys(lift.works).filter(n => lift.works[n][muscle] && sessions(n).length).sort((a, b) => lift.works[b][muscle] - lift.works[a][muscle] || sessions(b).at(-1).day.localeCompare(sessions(a).at(-1).day));

// Drawing
function spark(list, key = 'top') {
  const W = 220, H = 48, P = 5, from = Date.parse(list[0].day), span = Math.max(1, Date.parse(list.at(-1).day) - from);
  const values = list.map(s => s[key]), low = Math.min(...values), high = Math.max(...values);
  const at = s => [list.length < 2 ? W - P : P + (W - 2 * P) * (Date.parse(s.day) - from) / span, high === low ? H / 2 : H - P - (H - 2 * P) * (s[key] - low) / (high - low)].map(n => n.toFixed(1));
  const own = list.filter(s => !s.other), line = list.map(at).join(' '), end = at(list.at(-1));
  return svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'spark', 'aria-hidden': 'true' },
    svg('polygon', { points: `${at(list[0])[0]},${H} ${line} ${end[0]},${H}` }), svg('polyline', { points: line }),
    ...list.filter(s => s.other && s !== list.at(-1)).map(s => svg('circle', { cx: at(s)[0], cy: at(s)[1], r: 2.5, class: 'other' })),
    svg('circle', { cx: end[0], cy: end[1], r: 4, class: list.at(-1).other ? 'other' : '' }));
}
const dot = level => el('i', { className: `dot level${level}` });

// The panel: overview, one muscle, or one lift
function overview(state) {
  const last = lift.days.findLast(([d]) => d <= lift.asOf);
  const type = last?.[1].find(s => s.type)?.type;
  const chip = m => button('chip', () => pin({ muscle: m }), cap(m));
  return [
    el('h3', {}, lift.asOf === iso(new Date()) ? 'Recovery today' : longDay(lift.asOf)),
    el('p', { className: 'muted' }, last ? `Last session: ${type ? type + ', ' : ''}${ago(gap(last[0], lift.asOf))}, ${plural(last[1].length, 'set')}` : 'Before your first session'),
    ...LEVELS.map(([name, when], level) => {
      const muscles = EVERY_MUSCLE.filter(m => state[m]?.level === level);
      return el('div', { className: 'level' + (muscles.length ? '' : ' empty') }, dot(level), el('div', {}, el('strong', {}, name), el('span', { className: 'muted' }, ' ' + when), el('div', { className: 'chips' }, ...muscles.map(chip))));
    }),
    el('div', { className: 'level' }, dot(UNTRACKED), el('div', {}, el('strong', {}, 'No history'), el('p', { className: 'muted small' }, EVERY_MUSCLE.filter(m => !state[m]).map(cap).join(', ') || 'None'))),
    el('p', { className: 'muted small' }, 'Goes by days since you trained, not how you feel. Muscles that only helped with a lift start one step down.'),
  ];
}
function weekly(muscle) {
  const now = lift.asOf, monday = plus(now, -((new Date(now + 'T00:00Z').getUTCDay() + 6) % 7));
  const weeks = Array.from({ length: 12 }, (_, i) => ({ from: plus(monday, (i - 11) * 7), sets: 0 }));
  for (const s of seen()) { const w = weeks[11 + Math.floor(gap(monday, s.day) / 7)]; if (w) w.sets += lift.works[s.name][muscle] || 0 }
  const most = Math.max(1, ...weeks.map(w => w.sets));
  return el('div', {}, el('h4', {}, el('span', {}, 'Sets per week, last 12'), el('span', {}, `${weeks.at(-1).sets} this week`)),
    el('div', { className: 'weeks' }, ...weeks.map(w => tip(el('div', { className: 'week' }, el('i', { style: `height:${100 * w.sets / most}%` })), () => `${plural(w.sets, 'set')}, week of ${shortDay(w.from)}`))),
    el('p', { className: 'muted small' }, 'Lifts that only help count as half a set.'));
}
function musclePanel(muscle, state) {
  const s = state[muscle], names = liftsFor(muscle);
  if (!s) return [crumbs(cap(muscle)), el('p', { className: 'muted' }, 'No lifts logged for this yet. Log one and it lights up.')];
  return [crumbs(cap(muscle)),
    el('p', { className: 'status' }, dot(s.level), el('strong', {}, LEVELS[s.level][0]), ` · worked ${s.direct ? '' : 'as a helper '}${ago(s.days)}`),
    ...names.map(name => { const list = sessions(name); return button('row', () => pin({ lift: name, from: muscle }),
      el('span', { className: 'grow' }, short(name), el('span', { className: 'muted small' }, `${lift.works[name][muscle] < 1 ? 'helps · ' : ''}${setText(list.at(-1).best)}, ${ago(gap(list.at(-1).day, lift.asOf))}`)), spark(list)) }),
    weekly(muscle)];
}
const METRICS = { top: 'Top set', max: 'Est. 1-rep max', volume: 'Volume' };
function liftPanel(name) {
  const list = sessions(name);
  if (!list.length) return [crumbs(short(name)), el('p', { className: 'muted' }, 'Not done yet at this point.')];
  const best = bestOf(list), last = list.at(-1), first = list[0];
  const rows = list.map(s => ({ day: s.day, [METRICS[lift.metric]]: s[lift.metric], sets: `${s.sets.map(setText).join(', ')} lb${s.place ? ` · ${s.place}` : s.other ? ' · different equipment' : ''}` }));
  const stat = (label, value, sub) => el('div', {}, el('span', { className: 'muted small' }, label), el('b', {}, value), el('span', { className: 'muted small' }, sub));
  const works = Object.entries(lift.works[name]).sort((a, b) => b[1] - a[1]);
  return [crumbs(short(name)),
    el('p', { className: 'muted small' }, [kitOf(name), works.length ? works.map(([m, share]) => share < 1 ? `${m} (helps)` : m).join(', ') : 'not on the body map yet: ask your agent to add it'].filter(Boolean).join(' · ')),
    el('div', { className: 'stats' }, stat('Last', setText(last.best), ago(gap(last.day, lift.asOf))), stat('Best', setText(best), shortDay(best.day)), stat('Sessions', String(list.length), `since ${day(first.day).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}`)),
    el('div', { className: 'tabs' }, ...Object.entries(METRICS).map(([k, label]) => { const b = button('chip', () => { lift.metric = k; render() }, label); b.setAttribute('aria-pressed', lift.metric === k); return b })),
    plot('line', rows, { x: 'day', y: METRICS[lift.metric], label: 'sets', points: list.map(s => s.other) }),
    el('p', { className: 'muted small' }, 'Pounds, as logged.' + (list.some(s => s.other) ? ' Hollow points are different equipment, so they are left out of your best.' : '')),
    el('details', {}, el('summary', {}, 'Every session'), el('div', { className: 'scroll' }, ...list.toReversed().map(s => el('div', { className: 'session' }, el('span', { className: 'muted small' }, shortDay(s.day) + (s.place ? `, ${s.place}` : '')), el('div', { className: 'chips' }, ...s.sets.map(x => el('span', { className: 'chip' }, setText(x) + (x.side ? ` ${x.side}` : ''))))))))];
}
const crumbs = title => el('div', { className: 'crumbs' }, el('h3', {}, title), lift.pin ? button('section-button', () => pin(lift.pin.from ? { muscle: lift.pin.from } : null), lift.pin.from ? `back to ${lift.pin.from}` : 'show all') : '');

// One tooltip for everything
let tipBox;
const showTip = (e, text) => { tipBox.textContent = text; tipBox.hidden = false; const w = tipBox.offsetWidth; tipBox.style.left = Math.min(innerWidth - w - 8, Math.max(8, e.clientX - w / 2)) + 'px'; tipBox.style.top = Math.max(8, e.clientY - 44) + 'px' };
const tip = (node, text) => { node.addEventListener('pointermove', e => showTip(e, text())); node.addEventListener('pointerleave', () => { tipBox.hidden = true }); return node };

function pin(target) {
  const same = target && lift.pin && target.muscle === lift.pin.muscle && target.lift === lift.pin.lift;
  lift.pin = same ? null : target; lift.hover = null; render();
  body?.visit(lift.pin?.muscle ? [lift.pin.muscle] : lift.pin ? mains(lift.pin.lift) : []);
}
function setDay(d) { lift.asOf = d; $('scrub').value = gap(lift.days[0][0], d); render() }
function play() {
  if (lift.playing) { clearInterval(lift.playing); lift.playing = 0; return render() }
  const today = iso(new Date());
  if (lift.asOf >= today) lift.asOf = lift.days[0][0];
  lift.playing = setInterval(() => { if (lift.asOf >= today) return play(); setDay(plus(lift.asOf, 1)) }, 70);
  render();
}

let state = {};
function render() {
  const target = lift.hover || lift.pin;
  state = recovery();
  body?.paint(Object.fromEntries(EVERY_MUSCLE.map(m => [m, state[m]?.level ?? UNTRACKED])), target?.lift ? lift.works[target.lift] : target ? { [target.muscle]: 1 } : null);
  $('panel').replaceChildren(...(target?.lift ? liftPanel(target.lift) : target?.muscle ? musclePanel(target.muscle, state) : overview(state)));
  const today = lift.asOf === iso(new Date());
  $('play').textContent = lift.playing ? 'Pause' : 'Replay';
  $('asof').textContent = longDay(lift.asOf);
  $('today').hidden = today || Boolean(lift.playing);
  document.querySelector('#calendar .now')?.classList.remove('now');
  document.querySelector(`#calendar [data-day="${lift.asOf}"]`)?.classList.add('now');
}

const body3d = new Promise(done => window.body3d ? done(window.body3d) : addEventListener('body3d', () => done(window.body3d)));
let body;
async function buildBody() {
  if (body) return;
  $('body').replaceChildren(el('p', { className: 'muted' }, 'Loading the body'));
  try {
    const it = await body3d;
    await it.start({
      hover(m, e) {
        if (m) showTip(e, `${cap(m)}: ${state[m] ? `${LEVELS[state[m].level][0].toLowerCase()}, ${ago(state[m].days)}` : 'no history'}`); else tipBox.hidden = true;
        if (lift.playing || lift.pin || lift.hover?.muscle === (m || undefined)) return;
        lift.hover = m ? { muscle: m } : null;
        render();
      },
      tap: m => m ? pin({ muscle: m }) : lift.pin && pin(null),
    });
    body = it;
    buildCards(); render();
  } catch (e) {
    console.error(e);
    $('body').replaceChildren(el('p', { className: 'muted' }, 'The 3D body could not load here. The list still works.'));
  }
}
function buildCalendar() {
  const first = lift.days[0][0], today = iso(new Date()), start = plus(first, -((new Date(first + 'T00:00Z').getUTCDay() + 6) % 7));
  const byDay = new Map(lift.days), cells = [];
  let monday;
  for (let d = start; d <= today; d = plus(d, 1)) {
    const sets = byDay.get(d), date = d;
    const cell = sets ? button(`cell n${Math.min(3, Math.ceil(sets.length / 6))}`, () => { if (lift.playing) play(); setDay(date) }) : el('i', { className: 'cell' });
    cell.dataset.day = d;
    if (sets) { cell.ariaLabel = longDay(d); tip(cell, () => `${longDay(date)}: ${sets.find(s => s.type)?.type || 'session'}, ${plural(sets.length, 'set')}`) }
    if (cells.length % 7 === 0) monday = cell;
    if (d.endsWith('-01') || (d === start && +d.slice(8) < 22)) monday.dataset.month = day(d).toLocaleDateString(undefined, { month: 'short' });
    cells.push(cell);
  }
  $('calendar').replaceChildren(...cells);
  $('calendar').scrollLeft = 1e6;
  Object.assign($('scrub'), { min: 0, max: gap(first, today), value: gap(first, today) });
}
function buildCards() {
  const names = Object.keys(lift.works).sort((a, b) => sessions(b).at(-1).day.localeCompare(sessions(a).at(-1).day) || sessions(b).length - sessions(a).length);
  $('cards').replaceChildren(...names.map(name => {
    const list = sessions(name), last = list.at(-1);
    return button('card', () => { lift.pin = null; pin({ lift: name }); $('recovery').scrollIntoView({ behavior: 'smooth' }) }, body ? body.thumbnail(lift.works[name]) : el('span', { className: 'thumb' }),
      el('span', { className: 'grow' }, el('strong', {}, short(name)), el('span', { className: 'muted small' }, kitOf(name) || ' '), spark(list),
        el('span', { className: 'ends' }, el('span', {}, el('b', {}, setText(last.best)), el('span', { className: 'muted small' }, ago(gap(last.day, lift.asOf)))), el('span', {}, el('b', {}, setText(bestOf(list))), el('span', { className: 'muted small' }, 'best')))));
  }));
}

async function showLifts() {
  const data = await api('lifts');
  if (data.sets.error) return $('panel').replaceChildren(error(data.sets.error));
  prepare(data);
  $('recovery').hidden = $('lifts').hidden = !lift.sets.length;
  if (!lift.sets.length) return;
  buildBody(); buildCalendar(); buildCards(); render();
}
function startLifts() {
  document.body.append(tipBox = el('div', { className: 'tip', hidden: true }));
  $('play').onclick = play;
  $('today').onclick = () => setDay(iso(new Date()));
  $('scrub').oninput = e => { if (lift.playing) play(); setDay(plus(lift.days[0][0], +e.target.value)) };
  $('front').onclick = () => body?.turn(0);
  $('back').onclick = () => body?.turn(180);
}
