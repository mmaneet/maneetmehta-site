// Photo files live on the /backups volume, out of the agent's reach. The photos table only points at them.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import decode from 'heic-decode';
import sharp from 'sharp';
import { BASE } from './auth.js';
import { PHOTO_DIR, sql } from './db.js';

sharp.cache(false);
const refuse = (status, message) => { throw Object.assign(new Error(message), { status }) };

// sharp cannot decode iPhone HEIC files, so libheif does. The colour profile goes back in by hand
// (as a JPEG APP2 segment): without it, iPhone colours come out dull.
async function fromHeic(buffer) {
  const [{ width, height, data }, { icc }] = await Promise.all([decode({ buffer }), sharp(buffer).metadata().catch(() => ({}))]);
  const jpeg = await sharp(Buffer.from(data), { raw: { width, height, channels: 4 } }).jpeg({ quality: 97 }).toBuffer();
  if (!icc || icc.length > 65_000) return jpeg;
  const head = Buffer.from([0xff, 0xe2, 0, 0, ...Buffer.from('ICC_PROFILE\0'), 1, 1]);
  head.writeUInt16BE(icc.length + 16, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, icc, jpeg.subarray(2)]);
}

export async function savePhoto(buffer, { kind, note, at, entry_id }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) refuse(400, 'Send the image file itself as the request body');
  let image;
  try {
    const brands = buffer.toString('latin1', 4, 40);
    if (/^ftyp/.test(brands) && /hei[cxms]|hev[cxms]/.test(brands)) buffer = await fromHeic(buffer);
    const { format } = await sharp(buffer).metadata();
    if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error(format);
    // Turned upright, shrunk and written afresh as a small JPEG, to go easy on the volume.
    // sharp drops all metadata, so no location survives.
    image = await sharp(buffer, { failOn: 'error' }).autoOrient().resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' }).jpeg({ quality: 78, mozjpeg: true }).toBuffer({ resolveWithObject: true });
  } catch { refuse(415, 'Not a readable JPEG, PNG, WebP or HEIC image') }
  const { data, info } = image, file = `${crypto.randomUUID()}.jpg`;
  await fs.mkdir(PHOTO_DIR, { recursive: true });
  await fs.writeFile(`${PHOTO_DIR}/${file}`, data);
  const { rows: [photo] } = await sql(
    `insert into photos (at, kind, note, entry_id, file, mime_type) values (coalesce($1, now()), $2, $3, $4, $5, $6) returning id, at, kind, note, entry_id`,
    [at || null, kind || 'other', note || null, entry_id || null, file, 'image/jpeg']);
  return { ...photo, width: info.width, height: info.height, bytes: info.size };
}

// The row, plus the image: as stored, or shrunk to fit size pixels.
export async function readPhoto(id, size) {
  const { rows: [photo] } = await sql('select * from photos where id = $1', [id]);
  if (!photo) refuse(404, `No photo ${id}`);
  const path = `${PHOTO_DIR}/${photo.file.split('/').pop()}`;
  if (!size) return { photo, data: await fs.readFile(path) };
  return { photo: { ...photo, mime_type: 'image/jpeg' }, data: await sharp(path).resize(size, size, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg({ quality: 80 }).toBuffer() };
}

// Upload links: random, good for one saved photo and 10 minutes. A restart forgets them; ask for another.
const links = new Map();
export async function createUpload({ kind, note, at, entry_id }) {
  const { rows: [ok] } = await sql('select coalesce($1::timestamptz, now()) as at, $2::bigint is null or exists (select from entries where id = $2) as entry', [at ?? null, entry_id ?? null]);
  if (!ok.entry) throw new Error(`No entry ${entry_id}`);
  const token = crypto.randomBytes(32).toString('base64url'), expires = Date.now() + 600_000;
  links.set(token, { kind, note, at: ok.at, entry_id, expires });
  setTimeout(() => links.delete(token), 600_000).unref();
  return { upload_url: `${BASE}/health/upload/${token}`, method: 'PUT', expires_at: new Date(expires) };
}
export const findUpload = (req, res, next) => (req.link = links.get(req.params.token))?.expires > Date.now() ? next()
  : res.status(404).json({ error: 'This upload link was used, has expired or never existed. Ask for a new one.' });
export async function takeUpload(req, res) {
  const { token } = req.params;
  if (!links.delete(token)) return res.sendStatus(409); // two uploads at once: the first one wins
  try { res.status(201).json(await savePhoto(req.body, req.link)) }
  catch (e) { links.set(token, req.link); throw e } // nothing was saved, so the link still works until it expires
}
