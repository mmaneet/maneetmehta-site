import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { sql, rows } from './db.js';
import { lastSync, lastWeek } from './phone.js';
import { createUpload, readPhoto } from './photos.js';

const SCHEMA = `
  select n.nspname || '.' || c.relname as name,
    case c.relkind when 'v' then 'view' when 'm' then 'materialized view' else 'table' end as type,
    obj_description(c.oid, 'pg_class') as comment,
    (select json_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || coalesce(' -- ' || col_description(c.oid, a.attnum), '') order by a.attnum)
     from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
    case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid) end as definition
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_t%'
  order by 1`;

// Goes out with start.
const ALSO = `Photos are stored here now. When the user sends a picture worth keeping, call create_photo_upload and PUT the file to the link it returns. The photos table lists them (find ids with sql) and view_photo shows one, so you can compare progress pictures over time. If one of your notes says images are not stored, update it.
Apple Health syncs from the user's iPhone into health_metrics: daily totals of steps and active energy, plus weight, resting heart rate and sleep stages. daily_health is the view to read, one row per New York day, with a night's sleep under the day they woke up. health_last_7_days is its last week. An empty value is unknown, not zero. If last_health_sync is old, say the data is stale instead of reading anything into it. Every sync overwrites its last few days, so don't correct those rows by hand. health_sync_log lists every sync and rejected request.
The user's iPhone widget reads the next session's name from the plan note: keep a line there like "so push is next", and update it after each session.
The top of the health page shows that session's paragraph from the plan as today's lifts. Keep one paragraph per session, its lifts split by semicolons: "Name: first lift 10 3x8-10; second lift 20-25 3x10-12." It also reads "Daily: one thing, another thing." and ticks off what is logged that day.`;

const reply = (data, isError = false) => ({ isError, content: [{ type: 'text', text: JSON.stringify(data) }] });
const failed = e => reply({ error: e.message, detail: e.detail, hint: e.hint, position: e.position }, true);

function server() {
  const mcp = new McpServer({ name: 'health', version: '1.0.0' }, {
    instructions: "The user's personal training and health database. You own it. Call start first: it holds your instructions, the plan and recent entries.",
  });

  mcp.registerTool('start', {
    title: 'Start',
    description: 'Call this first, every conversation. Returns your instructions, the current plan and context, the names of any other notes, the time now, the last 40 entries, the last 7 days of Apple Health, the time it last synced and the database schema.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const [notes, entries, schema, health_last_7_days, last_health_sync] = await Promise.all([
      rows('select name, body from notes order by name'),
      rows('select * from entries order by at desc, id desc limit 40'),
      rows(SCHEMA),
      lastWeek(),
      lastSync(),
    ]);
    const main = ['instructions', 'plan', 'context'];
    return reply({
      ...(notes.error ? { notes } : {
        ...Object.fromEntries(main.map(name => [name, notes.find(n => n.name === name)?.body])),
        other_notes: notes.map(n => n.name).filter(n => !main.includes(n)),
      }),
      now: new Date(), also: ALSO, last_health_sync, health_last_7_days, last_entries: entries, schema,
    });
  });

  mcp.registerTool('log', {
    title: 'Log',
    description: "Save one or many entries. Anything goes: a set, water, sleep, a mood, a strange machine. Only text is needed: keep the user's exact words. Put whatever structure is useful in data, in any shape, reusing earlier field names when they fit.",
    inputSchema: {
      entries: z.array(z.object({
        text: z.string().describe('What the user actually said'),
        kind: z.string().optional().describe('Free text, such as set, water, sleep or mood'),
        at: z.string().optional().describe('When it happened, ISO 8601 with an offset. Defaults to now.'),
        data: z.looseObject({}).or(z.any()).optional().describe('Any structure worth keeping, usually an object'),
      })),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ entries }) => sql(`
    insert into entries (at, kind, text, data)
    select coalesce(at, now()), coalesce(kind, 'raw'), text, coalesce(data, '{}')
    from jsonb_to_recordset($1) as x(at timestamptz, kind text, text text, data jsonb)
    returning *`, [JSON.stringify(entries)]).then(r => reply({ saved: r.rows }), failed));

  mcp.registerTool('sql', {
    title: 'SQL',
    description: `Run any SQL on this Postgres database and get the rows or the error. Reads, writes and schema changes are all fine. You own this database and should shape it as you see fit: fix and reshape data, add columns, tables, views and indexes, edit notes, build charts. It is backed up nightly. Several statements can go in one call; each call is its own connection, so keep a transaction inside one call.

The exercises table says which muscles each exercise works, for the body map on the user's page at /health. Add a row whenever a new exercise name appears.

The charts table is the user's dashboard on the same page, shown by position; changes appear on the next load. Each row has a title, sql, type and options:
- line, bar: the first column is x, every other numeric column is a line or set of bars. Options, all optional: x, y (column names), series (column whose values become separate lines), split (column whose values become separate small charts), label (column shown in tooltips), chart (raw Chart.js config, merged in).
- table: the rows. number: the first value, big; options.unit follows it.
- html: options.html, or the first value returned, in a sandboxed frame where scripts run and the result is the global "rows". options.height in pixels.`,
    inputSchema: { query: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ query }) => sql(query).then(result => {
    const results = [result].flat().map(r => r.fields?.length ? r.rows : { command: r.command, rows_affected: r.rowCount });
    return reply(results.length === 1 ? results[0] : results);
  }, failed));

  mcp.registerTool('create_photo_upload', {
    title: 'Create photo upload',
    description: 'Get a link for storing one photo. Send the image file to it as the body of a plain HTTP PUT, such as curl -T photo.jpg "<upload_url>", within 10 minutes; no login or headers needed. JPEG, PNG, WebP or HEIC, up to 20 MB. It answers with the photo\'s id. Each link stores one photo.',
    inputSchema: {
      kind: z.enum(['progress', 'food', 'other']),
      note: z.string().optional().describe('What it shows, or what the user said about it'),
      at: z.string().optional().describe('When it was taken, ISO 8601 with an offset. Defaults to now.'),
      entry_id: z.number().int().optional().describe('The entry it belongs to, such as the meal'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, args => createUpload(args).then(reply, failed));

  mcp.registerTool('view_photo', {
    title: 'View photo',
    description: 'See a stored photo, shrunk to at most 1200 pixels. Find ids in the photos table.',
    inputSchema: { id: z.number().int() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ id }) => readPhoto(id, 1200).then(({ photo: { file, ...photo }, data }) => ({
    content: [{ type: 'text', text: JSON.stringify(photo) }, { type: 'image', data: data.toString('base64'), mimeType: photo.mime_type }],
  }), failed));

  return mcp;
}

// Stateless: a new server per request, so a redeploy never drops a session.
export async function handleMcp(req, res) {
  if (req.method !== 'POST') return res.sendStatus(405);
  const mcp = server();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => mcp.close());
  await mcp.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
