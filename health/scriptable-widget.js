// Health widget for the Scriptable app: medium, small and Lock Screen.
// The token is kept in the Scriptable Keychain. Run this once in the app to paste it.
const PAGE = 'https://maneetmehta.com/health', KEY = 'health_widget_token';
const fm = FileManager.local(), file = fm.joinPath(fm.documentsDirectory(), 'health-widget.json');

// Today's numbers, or the last saved ones and what went wrong.
async function load() {
  try {
    if (!Keychain.contains(KEY)) throw new Error('Run the script to add the token');
    const request = new Request(PAGE + '/widget');
    request.headers = { Authorization: 'Bearer ' + Keychain.get(KEY) };
    request.timeoutInterval = 10;
    const data = await request.loadJSON();
    if (request.response.statusCode !== 200) throw new Error(request.response.statusCode === 401 ? 'Token refused' : 'Server error');
    try { fm.writeString(file, JSON.stringify(data)) } catch (e) {}
    return { data };
  } catch (e) {
    let data = null;
    try { data = JSON.parse(fm.readString(file)) } catch (none) {}
    return { data, problem: /token/i.test(e.message) ? e.message : 'Offline' };
  }
}

const both = (light, dark) => Color.dynamic(new Color(light), new Color(dark));
const ink = both('#111111', '#f5f5f5'), soft = both('#6b6b6b', '#a3a3a8'), paper = both('#ffffff', '#1a1a1c'), red = both('#d2243a', '#ff5560');
const show = value => value === null || value === undefined ? '–' : Number(value).toLocaleString('en-US');
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : '';
function time(iso) {
  const f = new DateFormatter();
  f.locale = 'en_US';
  f.dateFormat = new Date(iso).toDateString() === new Date().toDateString() ? 'h:mm a' : 'MMM d, h:mm a';
  return f.string(new Date(iso));
}
function text(to, string, size, color, weight = '', least = 0.6) { // weight: 'semibold', 'boldRounded', ...
  const t = to.addText(string);
  t.font = Font[weight ? weight + 'SystemFont' : 'systemFont'](size);
  if (color) t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = least;
  return t;
}
function icon(to, name, size, color) {
  const i = to.addImage(SFSymbol.named(name).image);
  i.imageSize = new Size(size, size);
  i.tintColor = color;
}
function stack(to, down, width) {
  const s = to.addStack();
  if (down) s.layoutVertically(); else s.centerAlignContent();
  if (width) s.size = new Size(width, 0);
  return s;
}

// Protein as a ring. Drawings cannot follow light and dark mode, so its colors work on both.
function ring(to, d, size) {
  const c = new DrawContext(), thick = size * 0.11, r = (size - thick) / 2, share = Math.min((d.protein_g || 0) / d.protein_goal_g, 1);
  c.size = new Size(size, size); c.opaque = false; c.respectScreenScale = true;
  c.setStrokeColor(new Color('#808080', 0.25)); c.setLineWidth(thick);
  c.strokeEllipse(new Rect(thick / 2, thick / 2, 2 * r, 2 * r));
  c.setFillColor(new Color('#ea3a45'));
  const steps = Math.ceil(share * 240); // there is no arc to draw, so lay dots along it
  for (let i = 0; steps && i <= steps; i++) {
    const a = 2 * Math.PI * share * i / steps - Math.PI / 2;
    c.fillEllipse(new Rect(size / 2 + r * Math.cos(a) - thick / 2, size / 2 + r * Math.sin(a) - thick / 2, thick, thick));
  }
  const s = to.addStack();
  s.size = new Size(size, size); s.backgroundImage = c.getImage(); s.layoutVertically();
  s.addSpacer();
  for (const [string, points, color, weight] of [[show(d.protein_g), size * 0.29, ink, 'boldRounded'], [`of ${d.protein_goal_g} g`, size * 0.13, soft]]) {
    const line = stack(s); line.addSpacer(); text(line, string, points, color, weight); line.addSpacer();
  }
  s.addSpacer();
}
function check(to, c, size) {
  const line = stack(to);
  icon(line, c.done ? 'checkmark.circle.fill' : 'circle', size + 2, c.done ? red : soft);
  line.addSpacer(4);
  text(line, cap(c.name), size, c.done ? ink : soft, c.done ? 'semibold' : '');
}

const brief = name => cap(name.replace(/ \(.*\)$/, '').replace(/^single[- ]arm /i, '1-arm '));
// The plan's lifts, weights in lb. Once a session of another kind than the next one is logged, that is what was done today.
function session(d) {
  const next = d.next_session, done = d.done || [], over = done.length > 0 && !(d.done_type && next && next.toLowerCase().endsWith(d.done_type.toLowerCase()));
  const rest = /rest/i.test(next || '');
  const sets = list => list.every(s => s[0] === list[0][0]) ? [show(list[0][0]), '× ' + list.map(s => show(s[1])).join(', ')] : ['', list.map(s => s.map(show).join('×')).join(', ')];
  return {
    title: over ? `${cap(d.done_type || 'session')} done` : rest ? 'Rest day' : next ? `${cap(next)} day` : 'No session planned',
    note: over ? (next ? 'Next: ' + next : '') : done.length ? done.reduce((n, l) => n + l.sets.length, 0) + ' sets in' : d.sessions_this_week ? d.sessions_this_week + ' this week' : '',
    over,
    rows: over ? done.map(l => [brief(l.name), ...sets(l.sets)]) : (d.lifts || []).map(l => [brief(l.name), (l.weight || '').replace('about ', '~'), l.sets.replaceAll(' ', '')]),
    empty: rest ? 'Nothing to lift today' : next ? 'No lifts in the plan yet' : 'Tell Claude what is next',
  };
}

function medium(w, d, status) {
  const row = w.addStack(), left = stack(row, true), day = session(d);
  left.addSpacer();
  ring(left, d, 80);
  left.addSpacer(8);
  for (const c of (d.checks || []).slice(0, 1)) { const line = stack(left, false, 80); line.addSpacer(); check(line, c, 12); line.addSpacer(); }
  left.addSpacer();
  row.addSpacer(14);

  const right = stack(row, true), head = stack(right);
  if (day.over) { icon(head, 'checkmark.circle.fill', 16, red); head.addSpacer(5); }
  text(head, day.title, 17, ink, 'boldRounded');
  head.addSpacer();
  if (day.note) text(head, day.note, 11, soft);
  right.addSpacer(4);
  const most = day.rows.length > 5 ? 4 : 5;
  for (const [name, weight, sets] of day.rows.slice(0, most)) {
    const line = stack(right);
    text(line, name, 12, ink);
    line.addSpacer(6); line.addSpacer();
    if (weight) { text(line, weight, 12, ink, 'semibold', 0.9); line.addSpacer(5); } // so a long name shrinks first
    text(line, sets, 12, soft, '', 0.9);
    right.addSpacer(2);
  }
  if (day.rows.length > most) text(right, `+ ${day.rows.length - most} more`, 11, soft);
  if (!day.rows.length) text(right, day.empty, 13, soft);
  right.addSpacer();
  const foot = stack(right);
  icon(foot, 'figure.walk', 12, red); foot.addSpacer(3); text(foot, show(d.steps), 11, ink, 'semibold');
  foot.addSpacer(9);
  icon(foot, 'drop.fill', 11, red); foot.addSpacer(3); text(foot, show(d.water_oz) + ' oz', 11, ink, 'semibold');
  foot.addSpacer(); foot.addSpacer(6);
  text(foot, status, 10, soft);
}
function small(w, d, status) {
  const row = stack(w), day = session(d);
  ring(row, d, 66);
  row.addSpacer();
  const side = stack(row, true);
  for (const [name, value] of [['figure.walk', show(d.steps)], ['drop.fill', show(d.water_oz) + ' oz']]) {
    const line = stack(side); icon(line, name, 12, red); line.addSpacer(3); text(line, value, 11, ink, 'semibold'); side.addSpacer(5);
  }
  w.addSpacer();
  text(w, day.title, 15, ink, 'boldRounded');
  for (const c of (d.checks || []).slice(0, 1)) { w.addSpacer(2); check(w, c, 12); }
  w.addSpacer(3);
  text(w, status, 9, soft);
}
function lockScreen(w, d, status, stale) {
  const day = session(d), c = (d.checks || [])[0];
  text(w, day.title, 14, null, 'semibold');
  text(w, `Protein ${show(d.protein_g)}/${d.protein_goal_g} g`, 12);
  text(w, stale ? status : c ? `${cap(c.name)} ${c.done ? '✓' : 'not yet'}` : `${show(d.steps)} steps`, 12);
}

async function build(family) {
  const { data, problem } = await load(), w = new ListWidget(), lock = family.startsWith('accessory');
  w.url = PAGE; // a tap opens the page
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  if (!lock) { w.backgroundColor = paper; w.setPadding(14, 16, 12, 16) }
  if (!data) { text(w, 'Health', 14, lock ? null : ink, 'semibold'); text(w, problem, 12, lock ? null : soft).lineLimit = 3; return w }
  const status = problem ? `${problem}, ${time(data.at)}` : time(data.at); // the time these numbers are from
  if (family === 'accessoryInline' || family === 'accessoryCircular') text(w, family === 'accessoryInline' ? `${show(data.protein_g)}/${data.protein_goal_g} g protein` : show(data.protein_g) + ' g', 14, null, 'semibold');
  else (lock ? lockScreen : family === 'small' ? small : medium)(w, data, status, Boolean(problem));
  return w;
}

if (config.runsInApp) {
  let choice = 0;
  if (Keychain.contains(KEY)) {
    const menu = new Alert();
    menu.title = 'Health widget';
    for (const name of ['Preview medium', 'Preview small', 'Preview Lock Screen', 'Replace token']) menu.addAction(name);
    menu.addCancelAction('Close');
    choice = await menu.presentSheet();
  } else choice = 3;
  if (choice === 3) {
    const ask = new Alert();
    ask.title = 'Widget token';
    ask.message = 'Paste WIDGET_TOKEN from Railway.';
    ask.addSecureTextField('token');
    ask.addAction('Save');
    ask.addCancelAction('Cancel');
    if (await ask.present() === 0 && ask.textFieldValue(0).trim()) { Keychain.set(KEY, ask.textFieldValue(0).trim()); choice = 0 } else choice = -1;
  }
  const family = ['medium', 'small', 'accessoryRectangular'][choice];
  if (family) await (await build(family))[{ small: 'presentSmall', medium: 'presentMedium', accessoryRectangular: 'presentAccessoryRectangular' }[family]]();
} else Script.setWidget(await build(config.widgetFamily || 'small'));
Script.complete();
