require('dotenv').config();

const path = require('path');
const crypto = require('crypto');

const express = require('express');

const pool = require('./db');
const bcrypt = require('bcrypt');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);

const app = express();

const PORT = process.env.PORT || 3000;

const VOLTAGE = Number(process.env.LINE_VOLTAGE || 120);

const COST_PER_KWH = Number(process.env.COST_PER_KWH || 0.12);

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('Set SESSION_SECRET in backend/.env (at least 32 characters)');
}
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(session({
  store: new PgSession({ pool, tableName: 'user_sessions', createTableIfMissing: true }),
  name: 'sige.sid', secret: process.env.SESSION_SECRET,
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 86400000 }
}));
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('Origin');
  if (origin) {
    try {
      const target = new URL(origin);
      if (target.host !== req.get('Host') || target.protocol !== `${req.protocol}:`) {
        return res.status(403).json({ error: 'Cross-origin request rejected' });
      }
    } catch { return res.status(403).json({ error: 'Invalid Origin' }); }
  }
  next();
});
const requireAuth = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Please log in' });
  next();
};
const sessionLogin = (req, userId) => new Promise((resolve, reject) => {
  req.session.regenerate((err) => {
    if (err) return reject(err);
    req.session.userId = String(userId);
    req.session.save((saveErr) => saveErr ? reject(saveErr) : resolve());
  });
});
const validEmail = (value) => /^\S+@\S+\.\S+$/.test(value) && value.length <= 255;
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, image_url: u.image_url });

app.use(express.static(path.join(__dirname, '../frontend')));

const ready = (async () => {

  const exists = async (sql) => (await pool.query(sql)).rowCount > 0;

  if (!(await exists("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='rooms'"))) {

    await pool.query(`CREATE TABLE rooms (

      id BIGSERIAL PRIMARY KEY,

      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,

      name VARCHAR(100) NOT NULL,

      created DATE NOT NULL DEFAULT CURRENT_DATE)`);

  }

  if (!(await exists("SELECT 1 FROM information_schema.columns WHERE table_name='electronic_devices' AND column_name='room_id'"))) {

    await pool.query('ALTER TABLE electronic_devices ADD COLUMN room_id BIGINT REFERENCES rooms(id) ON DELETE SET NULL');

  }
  await pool.query('ALTER TABLE electronic_devices ADD COLUMN IF NOT EXISTS device_token_hash VARCHAR(64)');
  await pool.query('ALTER TABLE electronic_devices ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ');
  await pool.query("ALTER TABLE electronic_devices ADD COLUMN IF NOT EXISTS relay_desired VARCHAR(3) NOT NULL DEFAULT 'off'");
  await pool.query("ALTER TABLE electronic_devices ADD COLUMN IF NOT EXISTS relay_reported VARCHAR(3)");
  await pool.query("ALTER TABLE electronic_devices ADD COLUMN IF NOT EXISTS relay_reported_at TIMESTAMPTZ");

  if (await exists("SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='image_url' AND data_type <> 'text'")) {

    await pool.query('ALTER TABLE users ALTER COLUMN image_url TYPE TEXT');

  }

})().catch((e) => { console.error('Schema check failed:', e.message); process.exit(1); });

function normalizeMac(v) {

  const hex = String(v || '').trim().replace(/[:\-\s]/g, '').toUpperCase();

  return /^[0-9A-F]{12}$/.test(hex) ? hex.match(/../g).join(':') : null;

}

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: 'Server error' }); });
app.post('/api/auth/register', wrap(async (req, res) => {
  const { name, email, password } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!cleanName || cleanName.length > 100 || !validEmail(cleanEmail) ||
      typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ error: 'Enter a name, valid email and password of 12-72 UTF-8 bytes' });
  }
  const hashing = await bcrypt.hash(password, 12);
  try {
    const result = await pool.query(
      'INSERT INTO users (name, email, hashing) VALUES ($1,$2,$3) RETURNING id, name, email, image_url',
      [cleanName, cleanEmail, hashing]
    );
    await sessionLogin(req, result.rows[0].id);
    res.status(201).json(publicUser(result.rows[0]));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Email already registered' });
    throw e;
  }
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body?.password;
  if (!validEmail(email) || typeof password !== 'string') {
    return res.status(400).json({ error: 'Invalid email or password' });
  }
  const r = await pool.query('SELECT id, name, email, image_url, hashing FROM users WHERE LOWER(email)=$1', [email]);
  const user = r.rows[0];
  const ok = user && user.hashing.startsWith('$2') && await bcrypt.compare(password, user.hashing);
  if (!ok) return res.status(401).json({ error: 'Invalid email or password' });
  await sessionLogin(req, user.id);
  res.json(publicUser(user));
}));
app.post('/api/auth/logout', requireAuth, wrap(async (req, res) => {
  await new Promise((resolve, reject) => req.session.destroy(err => err ? reject(err) : resolve()));
  res.clearCookie('sige.sid');
  res.status(204).end();
}));
app.get('/api/me', requireAuth, wrap(async (req, res) => {

  const r = await pool.query('SELECT id, name, email, image_url FROM users WHERE id=$1', [req.session.userId]);

  if (!r.rowCount) return res.status(401).json({ error: 'Please log in' });
  res.json(r.rows[0]);

}));

app.put('/api/me', requireAuth, wrap(async (req, res) => {

  const cur = (await pool.query('SELECT name, email, image_url FROM users WHERE id=$1', [req.session.userId])).rows[0];

  if (!cur) return res.status(404).json({ error: 'User not found' });
  const body = req.body || {};

  const name = body.name !== undefined ? body.name : cur.name;

  const email = body.email !== undefined ? String(body.email).trim().toLowerCase() : cur.email;

  let image = cur.image_url;

  if ('image_url' in body) {

    image = body.image_url || null;

    if (image && (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 300000)) {

      return res.status(400).json({ error: 'The photo must be a small JPEG, PNG or WebP image' });

    }

  }

  if (!name || !String(name).trim() || !/^\S+@\S+\.\S+$/.test(email || '')) return res.status(400).json({ error: 'A name and a valid email are required' });

  try {

    const r = await pool.query('UPDATE users SET name=$1, email=$2, image_url=$3 WHERE id=$4 RETURNING id, name, email, image_url', [String(name).trim(), email, image, req.session.userId]);

    res.json(r.rows[0]);

  } catch (e) {

    if (e.code === '23505') return res.status(409).json({ error: 'That email is already in use' });

    throw e;

  }

}));

async function roomOk(id, userId) {

  if (!id) return true;

  return (await pool.query('SELECT 1 FROM rooms WHERE id=$1 AND user_id=$2', [id, userId])).rowCount > 0;

}

app.get('/api/rooms', requireAuth, wrap(async (req, res) => {

  res.json((await pool.query('SELECT id, name FROM rooms WHERE user_id=$1 ORDER BY id', [req.session.userId])).rows);

}));

app.post('/api/rooms', requireAuth, wrap(async (req, res) => {

  const name = ((req.body || {}).name || '').trim();

  if (!name) return res.status(400).json({ error: 'A room name is required' });

  const r = await pool.query('INSERT INTO rooms (user_id, name) VALUES ($1,$2) RETURNING id, name', [req.session.userId, name]);

  res.status(201).json(r.rows[0]);

}));

app.patch('/api/rooms/:id', requireAuth, wrap(async (req, res) => {

  const name = ((req.body || {}).name || '').trim();

  if (!name) return res.status(400).json({ error: 'A room name is required' });

  const r = await pool.query('UPDATE rooms SET name=$1 WHERE id=$2 AND user_id=$3 RETURNING id, name', [name, req.params.id, req.session.userId]);

  if (!r.rowCount) return res.status(404).json({ error: 'Room not found' });

  res.json(r.rows[0]);

}));

app.delete('/api/rooms/:id', requireAuth, wrap(async (req, res) => {

  const r = await pool.query('DELETE FROM rooms WHERE id=$1 AND user_id=$2', [req.params.id, req.session.userId]);

  res.status(r.rowCount ? 204 : 404).end();

}));

const DEVICES_SQL = `

  SELECT d.id, d.device_name, d.device_type, d.mac_address, d.status, d.relay_desired, d.relay_reported, d.relay_reported_at, d.room_id, d.last_seen, (d.last_seen > NOW() - INTERVAL '90 seconds') AS connected, (d.device_token_hash IS NOT NULL) AS paired,

         r.current, r.power, r.recorded,

         (SELECT COALESCE(SUM(energy), 0) FROM energy_history

          WHERE device_id = d.id AND recorded >= date_trunc('day', NOW())) AS today_kwh

  FROM electronic_devices d

  LEFT JOIN LATERAL (

    SELECT current, power, recorded FROM energy_history

    WHERE device_id = d.id ORDER BY recorded DESC LIMIT 1

  ) r ON true

  WHERE d.user_id = $1

  ORDER BY d.id`;

app.get('/api/devices', requireAuth, wrap(async (req, res) => {

  res.json((await pool.query(DEVICES_SQL, [req.session.userId])).rows);

}));

app.post('/api/devices', requireAuth, wrap(async (req, res) => {

  const { device_name, device_type, room_id } = req.body || {};

  const mac_address = normalizeMac((req.body || {}).mac_address);

  if (!device_name || !String(device_name).trim()) return res.status(400).json({ error: 'Enter a name for the device' });

  if (!mac_address) return res.status(400).json({ error: 'Enter a valid MAC address, for example AA:BB:CC:DD:EE:FF' });

  if (!(await roomOk(room_id, req.session.userId))) return res.status(400).json({ error: 'Room not found' });

  try {

    const r = await pool.query(

      `INSERT INTO electronic_devices (user_id, mac_address, device_name, device_type, room_id)

       VALUES ($1,$2,$3,$4,$5) RETURNING *`,

      [req.session.userId, mac_address, device_name.trim(), device_type || null, room_id || null]);

    res.status(201).json(r.rows[0]);

  } catch (e) {

    if (e.code === '23505') return res.status(409).json({ error: 'That MAC address is already registered' });

    throw e;

  }

}));
app.post('/api/devices/:id/credential', requireAuth, wrap(async (req, res) => {
  const token = crypto.randomBytes(32).toString('hex');
  const digest = crypto.createHash('sha256').update(token).digest('hex');
  const r = await pool.query(
    "UPDATE electronic_devices SET device_token_hash=$1, last_seen=NULL, relay_desired='off', relay_reported=NULL, relay_reported_at=NULL WHERE id=$2 AND user_id=$3 RETURNING id, device_name, mac_address",
    [digest, req.params.id, req.session.userId]
  );
  if (!r.rowCount) return res.status(404).json({ error: 'Device not found' });
  res.json({ ...r.rows[0], token });
}));
app.post('/api/device/heartbeat', wrap(async (req, res) => {
  const auth = req.get('Authorization') || '';
  const match = /^Bearer ([a-f0-9]{64})$/.exec(auth);
  const mac = normalizeMac(req.body?.mac_address);
  if (!match || !mac) return res.status(401).json({ error: 'Device authentication required' });
  const digest = crypto.createHash('sha256').update(match[1]).digest('hex');
  const r = await pool.query(
    'UPDATE electronic_devices SET last_seen=NOW() WHERE mac_address=$1 AND device_token_hash=$2 RETURNING id',
    [mac, digest]
  );
  if (!r.rowCount) return res.status(401).json({ error: 'Invalid device credentials' });
  res.json({ ok: true });
}));
app.patch('/api/devices/:id/status', requireAuth, wrap(async (req, res) => {
  const state = req.body?.status;
  if (state !== 'on' && state !== 'off') return res.status(400).json({ error: 'status must be on or off' });
  const r = await pool.query(
    `UPDATE electronic_devices SET relay_desired=$1
     WHERE id=$2 AND user_id=$3 AND device_token_hash IS NOT NULL
     RETURNING id, relay_desired, relay_reported, relay_reported_at`,
    [state, req.params.id, req.session.userId]);
  if (!r.rowCount) return res.status(404).json({ error: 'Paired device not found' });
  res.json({ ...r.rows[0], pending: r.rows[0].relay_reported !== state });
}));
app.get('/api/device/control', wrap(async (req, res) => {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization') || '');
  const mac = normalizeMac(req.query.mac_address);
  if (!match || !mac) return res.status(401).json({ error: 'Device authentication required' });
  const digest = crypto.createHash('sha256').update(match[1]).digest('hex');
  const r = await pool.query('SELECT relay_desired FROM electronic_devices WHERE mac_address=$1 AND device_token_hash=$2', [mac, digest]);
  if (!r.rowCount) return res.status(401).json({ error: 'Invalid device credentials' });
  res.json({ desired: r.rows[0].relay_desired });
}));

app.post('/api/device/control/ack', wrap(async (req, res) => {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization') || '');
  const mac = normalizeMac(req.body?.mac_address);
  const state = req.body?.status;
  if (!match || !mac) return res.status(401).json({ error: 'Device authentication required' });
  if (state !== 'on' && state !== 'off') return res.status(400).json({ error: 'Invalid status' });
  const digest = crypto.createHash('sha256').update(match[1]).digest('hex');
  const r = await pool.query(
    `UPDATE electronic_devices SET relay_reported=$1, relay_reported_at=NOW()
     WHERE mac_address=$2 AND device_token_hash=$3 RETURNING relay_desired`,
    [state, mac, digest]);
  if (!r.rowCount) return res.status(401).json({ error: 'Invalid device credentials' });
  res.json({ ok: true, desired: r.rows[0].relay_desired });
}));

app.patch('/api/devices/:id', requireAuth, wrap(async (req, res) => {

  const { device_name, device_type } = req.body || {};

  if (!device_name || !device_name.trim()) return res.status(400).json({ error: 'device_name is required' });

  const hasRoom = 'room_id' in (req.body || {});

  const roomId = hasRoom ? (req.body.room_id || null) : null;

  if (hasRoom && !(await roomOk(roomId, req.session.userId))) return res.status(400).json({ error: 'Room not found' });

  const r = await pool.query(

    `UPDATE electronic_devices SET device_name=$1, device_type=COALESCE($2, device_type),

            room_id = CASE WHEN $5 THEN $6::bigint ELSE room_id END

     WHERE id=$3 AND user_id=$4 RETURNING id, device_name, device_type, room_id`,

    [device_name.trim(), device_type ?? null, req.params.id, req.session.userId, hasRoom, roomId]);

  if (!r.rowCount) return res.status(404).json({ error: 'Device not found' });

  res.json(r.rows[0]);

}));

app.delete('/api/devices/:id', requireAuth, wrap(async (req, res) => {

  const r = await pool.query('DELETE FROM electronic_devices WHERE id=$1 AND user_id=$2', [req.params.id, req.session.userId]);

  res.status(r.rowCount ? 204 : 404).end();

}));
app.post('/api/readings', wrap(async (req, res) => {
  const auth = req.get('Authorization') || '';
  const match = /^Bearer ([a-f0-9]{64})$/.exec(auth);
  const mac = normalizeMac(req.body?.mac_address);
  if (!match || !mac) return res.status(401).json({ error: 'Device authentication required' });

  const current = req.body?.current;
  if (typeof current !== 'number' || !Number.isFinite(current) || current < 0 || current > 100) {
    return res.status(400).json({ error: 'current must be a finite number from 0 to 100 A' });
  }
  const powerEstimate = current * VOLTAGE;
  const digest = crypto.createHash('sha256').update(match[1]).digest('hex');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const device = await client.query(
      'SELECT id FROM electronic_devices WHERE mac_address=$1 AND device_token_hash=$2 FOR UPDATE',
      [mac, digest]
    );
    if (!device.rowCount) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'Invalid device credentials' });
    }
    const deviceId = device.rows[0].id;
    const prev = await client.query(
      'SELECT recorded FROM energy_history WHERE device_id=$1 ORDER BY recorded DESC LIMIT 1',
      [deviceId]
    );
    const now = new Date();
    const seconds = prev.rowCount ? Math.max(0, Math.min(30, (now - new Date(prev.rows[0].recorded)) / 1000)) : 0;
    const energyEstimateKwh = powerEstimate * seconds / 3600000;
    await client.query(
      'INSERT INTO energy_history (device_id, current, power, energy, recorded) VALUES ($1,$2,$3,$4,$5)',
      [deviceId, current, powerEstimate, energyEstimateKwh, now]
    );
    await client.query('UPDATE electronic_devices SET last_seen=$1 WHERE id=$2', [now, deviceId]);
    await client.query('COMMIT');
    return res.json({ ok: true, current_a: current, power_estimate_pf1: powerEstimate,
      energy_estimate_kwh: energyEstimateKwh, calibrated: false });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

const RANGES = {

  day:   { unit: 'hour', start: "date_trunc('day', NOW())",   span: "INTERVAL '1 day'",   step: "INTERVAL '1 hour'" },

  week:  { unit: 'day',  start: "date_trunc('week', NOW())",  span: "INTERVAL '7 days'",  step: "INTERVAL '1 day'" },

  month: { unit: 'day',  start: "date_trunc('month', NOW())", span: "INTERVAL '1 month'", step: "INTERVAL '1 day'" },

};

function scopeFilter(room, device) {

  let sql = '';

  const params = [];

  if (room && room !== 'all') {

    if (room === 'none') sql += ' AND d.room_id IS NULL';

    else if (/^\d+$/.test(room)) { params.push(room); sql += ` AND d.room_id = $${params.length + 1}`; }

    else return null;

  }

  if (device && device !== 'all') {

    if (/^\d+$/.test(device)) { params.push(device); sql += ` AND d.id = $${params.length + 1}`; }

    else return null;

  }

  return { sql, params };

}

const inRoom = (d, room) => !room || room === 'all' || (room === 'none' ? !d.room_id : String(d.room_id) === room);

async function getHistory(range, userId, rf = { sql: '', params: [] }) {

  const c = RANGES[range];

  const rows = (await pool.query(

    `WITH bounds AS (SELECT ${c.start} AS s, ${c.start} + ${c.span} AS e),

          slots AS (SELECT g AS period FROM bounds, generate_series(bounds.s, bounds.e - INTERVAL '1 second', ${c.step}) g),

          agg AS (

            SELECT date_trunc('${c.unit}', h.recorded) AS period,

                   AVG(h.current) AS avg_current, AVG(h.power) AS avg_power, SUM(h.energy) AS energy_kwh

            FROM energy_history h JOIN electronic_devices d ON d.id = h.device_id, bounds

            WHERE d.user_id = $1${rf.sql} AND h.recorded >= bounds.s AND h.recorded < bounds.e

            GROUP BY 1)

     SELECT s.period, to_char(s.period, 'YYYY-MM-DD"T"HH24:MI:SS') AS local_time, a.avg_current, a.avg_power, a.energy_kwh

     FROM slots s LEFT JOIN agg a ON a.period = s.period ORDER BY s.period`, [userId, ...rf.params])).rows;

  const total = rows.reduce((s, r) => s + Number(r.energy_kwh || 0), 0);

  const span = (await pool.query(

    `SELECT EXTRACT(EPOCH FROM (MAX(h.recorded) - MIN(h.recorded))) / 3600 AS hours

     FROM energy_history h JOIN electronic_devices d ON d.id = h.device_id

     WHERE d.user_id = $1${rf.sql} AND h.recorded >= ${c.start} AND h.recorded < ${c.start} + ${c.span}`, [userId, ...rf.params])).rows[0];

  const hours = Math.max(Number(span.hours || 0), 1 / 60);

  return {

    range, voltage_assumed: VOLTAGE, cost_per_kwh: COST_PER_KWH,

    total_kwh: total,

    avg_power_w: total > 0 ? (total / hours) * 1000 : 0,

    estimated_cost: total * COST_PER_KWH,

    rows: rows.map((r) => ({

      period: r.local_time,

      energy_kwh: r.energy_kwh === null ? null : Number(r.energy_kwh),

      cost: r.energy_kwh === null ? null : Number(r.energy_kwh) * COST_PER_KWH,

    })),

  };

}

app.get('/api/history', requireAuth, wrap(async (req, res) => {

  const range = req.query.range || 'day';

  if (!RANGES[range]) return res.status(400).json({ error: 'range must be day, week or month' });

  const rf = scopeFilter(req.query.room, req.query.device);

  if (!rf) return res.status(400).json({ error: 'room must be all, none or a room id; device must be all or a device id' });

  res.json(await getHistory(range, req.session.userId, rf));

}));

app.get('/api/dashboard', requireAuth, wrap(async (req, res) => {

  const rf = scopeFilter(req.query.room);

  if (!rf) return res.status(400).json({ error: 'room must be all, none or a room id' });

  const devices = (await pool.query(DEVICES_SQL, [req.session.userId])).rows.filter((d) => inRoom(d, req.query.room));
  const recent = devices.filter((d) => d.connected && d.recorded &&
    (Date.now() - new Date(d.recorded).getTime()) < 90000);
  const power = recent.reduce((s, d) => s + Number(d.power || 0), 0);
  const current = recent.reduce((s, d) => s + Number(d.current || 0), 0);

  const series = (await pool.query(

    `SELECT bucket, SUM(avg_power) AS power FROM (

       SELECT h.device_id,

              to_timestamp(floor(extract(epoch FROM h.recorded) / 300) * 300) AS bucket,

              AVG(h.power) AS avg_power

       FROM energy_history h JOIN electronic_devices d ON d.id = h.device_id

       WHERE d.user_id = $1${rf.sql} AND h.recorded > NOW() - INTERVAL '60 minutes'

       GROUP BY 1, 2) t

     GROUP BY bucket ORDER BY bucket`, [req.session.userId, ...rf.params])).rows;

  const day = await getHistory('day', req.session.userId, rf);

  res.json({

    voltage_assumed: VOLTAGE, cost_per_kwh: COST_PER_KWH,
    measurement_note: "UNCALIBRATED: 120V assumed, power factor assumed 1; power/cost are estimates",

    current, power,

    cost_rate_hour: (power / 1000) * COST_PER_KWH,

    cost_today: day.estimated_cost,

    cost_series: day.rows,

    devices, series,

  });

}));

ready.then(() => app.listen(PORT, () => console.log(`SEMS backend running on http\://localhost:${PORT}`)));
