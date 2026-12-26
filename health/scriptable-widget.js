// Health widget for the Scriptable app: small, medium and Lock Screen.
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

const ink = Color.dynamic(new Color('#111111'), new Color('#f2f2f2')), soft = Color.dynamic(new Color('#6b6b6b'), new Color('#a0a0a0'));
const paper = Color.dynamic(new Color('#ffffff'), new Color('#1c1c1e')), track = Color.dynamic(new Color('#e8e8e8'), new Color('#3a3a3c')), blue = Color.dynamic(new Color('#257de0'), new Color('#338ced'));
const show = value => value === null || value === undefined ? '–' : Number(value).toLocaleString('en-US');
function time(iso) {
  const f = new DateFormatter();
  f.locale = 'en_US';
  f.dateFormat = new Date(iso).toDateString() === new Date().toDateString() ? 'h:mm a' : 'MMM d, h:mm a';
  return f.string(new Date(iso));
}
function text(to, string, size, color, bold) {
  const t = to.addText(string);
  t.font = bold ? Font.semiboldSystemFont(size) : Font.systemFont(size);
  if (color) t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.6;
  return t;
}
function column(to) { const s = to.addStack(); s.layoutVertically(); return s }
function bar(to, share, width) {
  const back = to.addStack();
  back.size = new Size(width, 6); back.cornerRadius = 3; back.backgroundColor = track; back.layoutHorizontally();
  if (share > 0) {
    const fill = back.addStack();
    fill.size = new Size(Math.max(6, width * Math.min(share, 1)), 6); fill.cornerRadius = 3; fill.backgroundColor = blue;
  }
  back.addSpacer();
}
const trained = d => d.trained_today ? 'Trained today' : 'Not trained yet';
const next = d => 'Next: ' + (d.next_session || '–');

function protein(to, d, width) {
  text(to, 'Protein', 12, soft);
  const line = to.addStack(); line.bottomAlignContent();
  text(line, show(d.protein_g), 30, ink, true);
  text(line, ` / ${d.protein_goal_g} g`, 13, soft);
  to.addSpacer(4);
  bar(to, (d.protein_g || 0) / d.protein_goal_g, width);
}
function small(w, d, status) {
  protein(w, d, 126);
  w.addSpacer(8);
  text(w, `${show(d.water_oz)} oz · ${show(d.steps)} steps`, 12, ink);
  text(w, `${d.trained_today ? 'Trained' : 'Not trained'} · ${show(d.sessions_this_week)} this wk`, 12, ink);
  text(w, next(d), 12, ink, true);
  w.addSpacer();
  text(w, status, 10, soft);
}
function medium(w, d, status) {
  const row = w.addStack();
  const left = column(row);
  protein(left, d, 130);
  left.addSpacer(10);
  text(left, trained(d), 13, ink);
  text(left, next(d), 13, ink, true);
  row.addSpacer();
  const right = column(row);
  for (const [label, value] of [['Water', show(d.water_oz) + ' oz'], ['Steps', show(d.steps)], ['Sessions this week', show(d.sessions_this_week)]]) {
    text(right, label, 11, soft);
    text(right, value, 16, ink, true);
    right.addSpacer(4);
  }
  w.addSpacer();
  text(w, status, 10, soft);
}
function lockScreen(w, d, status, stale) {
  text(w, `Protein ${show(d.protein_g)}/${d.protein_goal_g} g`, 14, null, true);
  text(w, `${show(d.water_oz)} oz · ${show(d.steps)} steps`, 12);
  text(w, stale ? status : `${d.trained_today ? 'Trained' : next(d)} · ${show(d.sessions_this_week)} this wk`, 12);
}

async function build(family) {
  const { data, problem } = await load(), w = new ListWidget(), lock = family.startsWith('accessory');
  w.url = PAGE; // a tap opens the page
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  if (!lock) { w.backgroundColor = paper; w.setPadding(14, 14, 12, 14) }
  if (!data) { text(w, 'Health', 14, lock ? null : ink, true); text(w, problem, 12, lock ? null : soft).lineLimit = 3; return w }
  const status = problem ? `${problem}. Saved ${time(data.at)}` : `Updated ${time(data.at)}`;
  if (family === 'accessoryInline' || family === 'accessoryCircular') text(w, family === 'accessoryInline' ? `${show(data.protein_g)}/${data.protein_goal_g} g protein` : show(data.protein_g) + ' g', 14, null, true);
  else (lock ? lockScreen : family === 'small' ? small : medium)(w, data, status, Boolean(problem));
  return w;
}

if (config.runsInApp) {
  let choice = 0;
  if (Keychain.contains(KEY)) {
    const menu = new Alert();
    menu.title = 'Health widget';
    for (const name of ['Preview small', 'Preview medium', 'Preview Lock Screen', 'Replace token']) menu.addAction(name);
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
  const family = ['small', 'medium', 'accessoryRectangular'][choice];
  if (family) await (await build(family))[{ small: 'presentSmall', medium: 'presentMedium', accessoryRectangular: 'presentAccessoryRectangular' }[family]]();
} else Script.setWidget(await build(config.widgetFamily || 'small'));
Script.complete();
