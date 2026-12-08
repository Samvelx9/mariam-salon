import { Router, raw } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../db.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireAdminAuth } from '../middleware/auth.js';
import { cleanString, isValidDate, isValidTime } from '../lib/validate.js';
import { phoneKey } from '../lib/phone.js';
import { todayDateStr, addDaysToDateStr, localToUtc, splitLocalDateTime } from '../lib/time.js';
import {
  bookingsQuery,
  getBookingWithItems,
  resolveItems,
  insertBookingWithItems,
  replaceItems,
  ADMIN_FIELDS,
} from '../services/bookings.js';
import {
  PROFILE_TEXT_COLUMNS,
  getProfileRow,
  shapeProfile,
  maxLengthFor,
  toCamel,
} from '../services/profile.js';
import { notifyGuest } from '../services/guestNotifications.js';
import { RECENT_BOOKINGS_SQL } from '../lib/popularity.js';
import { BOOKING_WINDOW_CHOICES, MIN_NOTICE_CHOICES, getBookingRules } from '../services/availability.js';
import {
  RETURN_AFTER_CHOICES,
  getReturnSettings,
  listDueClients,
  markContacted,
  readMessages,
  remindNow,
} from '../services/returnReminders.js';

export const adminRouter = Router();

const FOREIGN_KEY_VIOLATION = '23503';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const EXCLUSION_VIOLATION = '23P01';
const BOOKING_STATUSES = ['confirmed', 'completed', 'cancelled', 'no_show'];
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// ---------------------------------------------------------------------------
// Auth (public)
// ---------------------------------------------------------------------------

adminRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const username = cleanString(req.body?.username, 100);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      return res.status(400).json({ error: 'missing_credentials' });
    }

    const { rows } = await pool.query(
      'SELECT username, password_hash FROM admin_user WHERE id = 1'
    );
    const admin = rows[0];

    const valid = admin ? await bcrypt.compare(password, admin.password_hash) : false;
    if (!admin || !valid || admin.username !== username) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }

    const token = jwt.sign({ sub: 'admin', username }, process.env.JWT_SECRET, {
      expiresIn: '12h',
    });

    res.json({ token });
  })
);

adminRouter.use(requireAdminAuth);

// ---------------------------------------------------------------------------
// Salon profile (the guest landing page's content)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/profile',
  asyncHandler(async (_req, res) => {
    const row = await getProfileRow();
    if (!row) {
      return res.status(404).json({ error: 'profile_not_found' });
    }
    res.json(shapeProfile(row));
  })
);

// Every field is optional and may legitimately be blank — this is free-form
// copy, not validated business data — so a field simply omitted from the body
// keeps its current value, and one sent empty is cleared.
adminRouter.put(
  '/profile',
  asyncHandler(async (req, res) => {
    const assignments = [];
    const values = [];

    for (const column of PROFILE_TEXT_COLUMNS) {
      const sent = req.body?.[toCamel(column)];
      if (sent === undefined) continue;
      values.push(cleanString(sent, maxLengthFor(column)));
      assignments.push(`${column} = $${values.length}`);
    }

    if (assignments.length === 0) {
      return res.status(400).json({ error: 'no_fields_to_update' });
    }

    assignments.push('updated_at = now()');
    await pool.query(`UPDATE salon_profile SET ${assignments.join(', ')} WHERE id = 1`, values);

    res.json(shapeProfile(await getProfileRow()));
  })
);

// The image arrives as a raw body with its own Content-Type rather than as
// multipart — one file, no other fields, so multipart would only add a
// dependency and a parsing step for nothing.
adminRouter.put(
  '/profile/photo',
  raw({ type: PHOTO_MIME_TYPES, limit: '4mb' }),
  asyncHandler(async (req, res) => {
    const mime = req.get('content-type');
    if (!Buffer.isBuffer(req.body) || req.body.length === 0 || !PHOTO_MIME_TYPES.includes(mime)) {
      return res.status(400).json({ error: 'invalid_image', accepts: PHOTO_MIME_TYPES });
    }

    await pool.query(
      `UPDATE salon_profile
       SET photo_mime = $1, photo_data = $2, photo_updated_at = now(), updated_at = now()
       WHERE id = 1`,
      [mime, req.body]
    );

    res.json(shapeProfile(await getProfileRow()));
  })
);

adminRouter.delete(
  '/profile/photo',
  asyncHandler(async (_req, res) => {
    await pool.query(
      `UPDATE salon_profile
       SET photo_mime = NULL, photo_data = NULL, photo_updated_at = NULL, updated_at = now()
       WHERE id = 1`
    );
    res.json(shapeProfile(await getProfileRow()));
  })
);

// ---------------------------------------------------------------------------
// Service categories
// ---------------------------------------------------------------------------

const CATEGORY_COLUMNS = `id, slug, name_en, name_ru, name_hy,
       description_en, description_ru, description_hy, sort_order, is_active, is_hourly`;

const SERVICE_COLUMNS = `id, category_id, slug, name_en, name_ru, name_hy,
       duration_minutes, price_amd, sort_order, is_active`;

// The same list plus the treatment's pricing mode, for the read-only listing.
const SERVICE_COLUMNS_WITH_MODE = `s.id, s.category_id, s.slug, s.name_en, s.name_ru, s.name_hy,
       s.duration_minutes, s.price_amd, s.sort_order, s.is_active, c.is_hourly`;

adminRouter.get(
  '/categories',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT ${CATEGORY_COLUMNS} FROM service_categories ORDER BY sort_order, id`
    );
    res.json(rows);
  })
);

adminRouter.post(
  '/categories',
  asyncHandler(async (req, res) => {
    const name_en = cleanString(req.body?.nameEn, 200);
    const name_ru = cleanString(req.body?.nameRu, 200);
    const name_hy = cleanString(req.body?.nameHy, 200);
    const slug = cleanString(req.body?.slug, 100) || slugify(name_en);

    if (!name_en || !name_ru || !name_hy || !slug) {
      return res.status(400).json({ error: 'missing_fields' });
    }

    const sortOrder = Number(req.body?.sortOrder);
    try {
      const { rows } = await pool.query(
        `INSERT INTO service_categories
           (slug, name_en, name_ru, name_hy, description_en, description_ru, description_hy,
            sort_order, is_hourly)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${CATEGORY_COLUMNS}`,
        [
          slug,
          name_en,
          name_ru,
          name_hy,
          cleanString(req.body?.descriptionEn, 500),
          cleanString(req.body?.descriptionRu, 500),
          cleanString(req.body?.descriptionHy, 500),
          Number.isInteger(sortOrder) ? sortOrder : 0,
          Boolean(req.body?.isHourly),
        ]
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      if (err.code === UNIQUE_VIOLATION) {
        return res.status(409).json({ error: 'slug_taken' });
      }
      throw err;
    }
  })
);

adminRouter.patch(
  '/categories/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_category_id' });
    }

    const fields = [];
    const values = [];

    const nameKeys = { nameEn: 'name_en', nameRu: 'name_ru', nameHy: 'name_hy' };
    for (const [bodyKey, column] of Object.entries(nameKeys)) {
      if (req.body?.[bodyKey] === undefined) continue;
      const value = cleanString(req.body[bodyKey], 200);
      if (!value) return res.status(400).json({ error: `invalid_${bodyKey}` });
      values.push(value);
      fields.push(`${column} = $${values.length}`);
    }

    const descriptionKeys = {
      descriptionEn: 'description_en',
      descriptionRu: 'description_ru',
      descriptionHy: 'description_hy',
    };
    for (const [bodyKey, column] of Object.entries(descriptionKeys)) {
      if (req.body?.[bodyKey] === undefined) continue;
      values.push(cleanString(req.body[bodyKey], 500));
      fields.push(`${column} = $${values.length}`);
    }

    if (req.body?.sortOrder !== undefined) {
      const sortOrder = Number(req.body.sortOrder);
      if (!Number.isInteger(sortOrder)) {
        return res.status(400).json({ error: 'invalid_sort_order' });
      }
      values.push(sortOrder);
      fields.push(`sort_order = $${values.length}`);
    }

    if (req.body?.isActive !== undefined) {
      values.push(Boolean(req.body.isActive));
      fields.push(`is_active = $${values.length}`);
    }

    if (req.body?.isHourly !== undefined) {
      values.push(Boolean(req.body.isHourly));
      fields.push(`is_hourly = $${values.length}`);
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'no_fields_to_update' });
    }

    values.push(id);
    const { rows } = await pool.query(
      `UPDATE service_categories SET ${fields.join(', ')} WHERE id = $${values.length}
       RETURNING ${CATEGORY_COLUMNS}`,
      values
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'category_not_found' });
    }
    res.json(rows[0]);
  })
);

adminRouter.delete(
  '/categories/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_category_id' });
    }

    try {
      const { rowCount } = await pool.query('DELETE FROM service_categories WHERE id = $1', [id]);
      if (rowCount === 0) {
        return res.status(404).json({ error: 'category_not_found' });
      }
      res.status(204).end();
    } catch (err) {
      if (err.code === FOREIGN_KEY_VIOLATION) {
        return res.status(409).json({
          error: 'category_has_services',
          hint: 'Move or delete this category\'s services first, or deactivate it instead.',
        });
      }
      throw err;
    }
  })
);

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

adminRouter.get(
  '/services',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT ${SERVICE_COLUMNS_WITH_MODE},
              COALESCE(pop.recent_bookings, 0) AS recent_bookings
       FROM services s
       JOIN service_categories c ON c.id = s.category_id
       LEFT JOIN (${RECENT_BOOKINGS_SQL}) pop ON pop.service_id = s.id
       ORDER BY s.sort_order, s.id`
    );
    res.json(rows);
  })
);

adminRouter.post(
  '/services',
  asyncHandler(async (req, res) => {
    const name_en = cleanString(req.body?.nameEn, 200);
    const name_ru = cleanString(req.body?.nameRu, 200);
    const name_hy = cleanString(req.body?.nameHy, 200);
    const duration_minutes = Number(req.body?.durationMinutes);
    const price_amd = Number(req.body?.priceAmd);
    const category_id = Number(req.body?.categoryId);
    const sortOrder = Number(req.body?.sortOrder);
    const slug = cleanString(req.body?.slug, 100) || slugify(name_en);

    if (!name_en || !name_ru || !name_hy || !slug) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    if (!Number.isInteger(category_id)) {
      return res.status(400).json({ error: 'invalid_category' });
    }
    if (!Number.isInteger(duration_minutes) || duration_minutes <= 0) {
      return res.status(400).json({ error: 'invalid_duration' });
    }
    if (!Number.isInteger(price_amd) || price_amd < 0) {
      return res.status(400).json({ error: 'invalid_price' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO services
           (slug, category_id, name_en, name_ru, name_hy, duration_minutes, price_amd, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${SERVICE_COLUMNS}`,
        [
          slug,
          category_id,
          name_en,
          name_ru,
          name_hy,
          duration_minutes,
          price_amd,
          Number.isInteger(sortOrder) ? sortOrder : 0,
        ]
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      if (err.code === UNIQUE_VIOLATION) {
        return res.status(409).json({ error: 'slug_taken' });
      }
      if (err.code === FOREIGN_KEY_VIOLATION) {
        return res.status(400).json({ error: 'invalid_category' });
      }
      throw err;
    }
  })
);

adminRouter.patch(
  '/services/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_service_id' });
    }

    const fields = [];
    const values = [];
    let paramIndex = 1;

    const fieldMap = {
      nameEn: 'name_en',
      nameRu: 'name_ru',
      nameHy: 'name_hy',
      categoryId: 'category_id',
      durationMinutes: 'duration_minutes',
      priceAmd: 'price_amd',
      sortOrder: 'sort_order',
      isActive: 'is_active',
    };

    for (const [bodyKey, column] of Object.entries(fieldMap)) {
      if (req.body?.[bodyKey] === undefined) continue;

      let value = req.body[bodyKey];
      if (column === 'name_en' || column === 'name_ru' || column === 'name_hy') {
        value = cleanString(value, 200);
        if (!value) return res.status(400).json({ error: `invalid_${bodyKey}` });
      } else if (column === 'duration_minutes') {
        value = Number(value);
        if (!Number.isInteger(value) || value <= 0) {
          return res.status(400).json({ error: 'invalid_duration' });
        }
      } else if (column === 'price_amd') {
        value = Number(value);
        if (!Number.isInteger(value) || value < 0) {
          return res.status(400).json({ error: 'invalid_price' });
        }
      } else if (column === 'category_id') {
        value = Number(value);
        if (!Number.isInteger(value)) {
          return res.status(400).json({ error: 'invalid_category' });
        }
      } else if (column === 'sort_order') {
        value = Number(value);
        if (!Number.isInteger(value)) {
          return res.status(400).json({ error: 'invalid_sort_order' });
        }
      } else if (column === 'is_active') {
        value = Boolean(value);
      }

      fields.push(`${column} = $${paramIndex}`);
      values.push(value);
      paramIndex += 1;
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'no_fields_to_update' });
    }

    values.push(id);
    let rows;
    try {
      ({ rows } = await pool.query(
        `UPDATE services SET ${fields.join(', ')} WHERE id = $${paramIndex}
         RETURNING ${SERVICE_COLUMNS}`,
        values
      ));
    } catch (err) {
      if (err.code === FOREIGN_KEY_VIOLATION) {
        return res.status(400).json({ error: 'invalid_category' });
      }
      throw err;
    }

    if (!rows[0]) {
      return res.status(404).json({ error: 'service_not_found' });
    }
    res.json(rows[0]);
  })
);

adminRouter.delete(
  '/services/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_service_id' });
    }

    try {
      const { rowCount } = await pool.query('DELETE FROM services WHERE id = $1', [id]);
      if (rowCount === 0) {
        return res.status(404).json({ error: 'service_not_found' });
      }
      res.status(204).end();
    } catch (err) {
      if (err.code === FOREIGN_KEY_VIOLATION) {
        return res.status(409).json({
          error: 'service_has_bookings',
          hint: 'Deactivate the service instead (PATCH isActive:false) to preserve booking history.',
        });
      }
      throw err;
    }
  })
);

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

const WEEKLY_COLUMNS = 'day_of_week, is_open, start_time, end_time, lunch_start, lunch_end';

// Shared by the single-day and whole-week endpoints: a day is either closed
// (times cleared) or open with a start before its end, optionally with a lunch
// break that has to sit inside those hours. Returns { error } or { values }.
function readWeeklyDay(body, dayOfWeek) {
  const isOpen = Boolean(body?.isOpen);
  if (!isOpen) return { values: [dayOfWeek, false, null, null, null, null] };

  const startTime = body?.startTime;
  const endTime = body?.endTime;
  if (!isValidTime(startTime) || !isValidTime(endTime) || startTime >= endTime) {
    return { error: 'invalid_hours' };
  }

  const hasLunch = Boolean(body?.hasLunch ?? (body?.lunchStart && body?.lunchEnd));
  if (!hasLunch) return { values: [dayOfWeek, true, startTime, endTime, null, null] };

  const lunchStart = body?.lunchStart;
  const lunchEnd = body?.lunchEnd;
  if (!isValidTime(lunchStart) || !isValidTime(lunchEnd) || lunchStart >= lunchEnd) {
    return { error: 'invalid_lunch' };
  }
  if (lunchStart < startTime || lunchEnd > endTime) {
    return { error: 'lunch_outside_hours' };
  }
  return { values: [dayOfWeek, true, startTime, endTime, lunchStart, lunchEnd] };
}

adminRouter.get(
  '/availability/weekly',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT ${WEEKLY_COLUMNS} FROM weekly_hours ORDER BY day_of_week`
    );
    res.json(rows);
  })
);

// The admin screen edits the whole week at once behind a single Save, so the
// seven rows go up together and land in one transaction — a week half-saved
// because the fourth row was invalid would be worse than no save at all.
adminRouter.put(
  '/availability/weekly',
  asyncHandler(async (req, res) => {
    const days = req.body?.days;
    if (!Array.isArray(days) || days.length === 0) {
      return res.status(400).json({ error: 'missing_days' });
    }

    const updates = [];
    const seen = new Set();
    for (const day of days) {
      const dayOfWeek = Number(day?.dayOfWeek);
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6 || seen.has(dayOfWeek)) {
        return res.status(400).json({ error: 'invalid_day_of_week' });
      }
      seen.add(dayOfWeek);

      const parsed = readWeeklyDay(day, dayOfWeek);
      if (parsed.error) {
        return res.status(400).json({ error: parsed.error, dayOfWeek });
      }
      updates.push(parsed.values);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const values of updates) {
        const { rowCount } = await client.query(
          `UPDATE weekly_hours
           SET is_open = $2, start_time = $3, end_time = $4, lunch_start = $5, lunch_end = $6
           WHERE day_of_week = $1`,
          values
        );
        if (rowCount === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'day_not_found', dayOfWeek: values[0] });
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const { rows } = await pool.query(
      `SELECT ${WEEKLY_COLUMNS} FROM weekly_hours ORDER BY day_of_week`
    );
    res.json(rows);
  })
);

adminRouter.put(
  '/availability/weekly/:dayOfWeek',
  asyncHandler(async (req, res) => {
    const dayOfWeek = Number(req.params.dayOfWeek);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      return res.status(400).json({ error: 'invalid_day_of_week' });
    }

    const parsed = readWeeklyDay(req.body, dayOfWeek);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }

    const { rows } = await pool.query(
      `UPDATE weekly_hours
       SET is_open = $2, start_time = $3, end_time = $4, lunch_start = $5, lunch_end = $6
       WHERE day_of_week = $1
       RETURNING ${WEEKLY_COLUMNS}`,
      parsed.values
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'day_not_found' });
    }
    res.json(rows[0]);
  })
);

// When guests may book: how far ahead at the least, and how far into the
// future at the most. Each saves on its own, as soon as it's picked.
adminRouter.get(
  '/availability/booking-rules',
  asyncHandler(async (_req, res) => {
    res.json(await getBookingRules());
  })
);

adminRouter.patch(
  '/availability/booking-rules',
  asyncHandler(async (req, res) => {
    const sets = [];
    const values = [];
    if (req.body?.minNoticeMinutes !== undefined) {
      const minutes = Number(req.body.minNoticeMinutes);
      if (!MIN_NOTICE_CHOICES.includes(minutes)) return res.status(400).json({ error: 'invalid_min_notice' });
      values.push(minutes);
      sets.push(`min_notice_minutes = $${values.length}`);
    }
    if (req.body?.bookingWindowDays !== undefined) {
      const days = Number(req.body.bookingWindowDays);
      if (!BOOKING_WINDOW_CHOICES.includes(days)) return res.status(400).json({ error: 'invalid_booking_window' });
      values.push(days);
      sets.push(`booking_window_days = $${values.length}`);
    }
    if (sets.length > 0) {
      await pool.query(`UPDATE salon_profile SET ${sets.join(', ')} WHERE id = 1`, values);
    }
    res.json(await getBookingRules());
  })
);

adminRouter.get(
  '/availability/blocks',
  asyncHandler(async (req, res) => {
    const from = isValidDate(req.query.from) ? req.query.from : todayDateStr();
    const to = isValidDate(req.query.to) ? req.query.to : addDaysToDateStr(from, 365);

    const { rows } = await pool.query(
      `SELECT id, date, start_time, end_time, note FROM availability_blocks
       WHERE date BETWEEN $1 AND $2 ORDER BY date, start_time NULLS FIRST`,
      [from, to]
    );
    res.json(rows);
  })
);

adminRouter.post(
  '/availability/blocks',
  asyncHandler(async (req, res) => {
    const date = req.body?.date;
    const startTime = req.body?.startTime ?? null;
    const endTime = req.body?.endTime ?? null;
    const note = cleanString(req.body?.note, 300) || null;

    if (!isValidDate(date)) {
      return res.status(400).json({ error: 'invalid_date' });
    }
    if ((startTime === null) !== (endTime === null)) {
      return res.status(400).json({ error: 'provide_both_times_or_neither' });
    }
    if (startTime !== null && (!isValidTime(startTime) || !isValidTime(endTime) || startTime >= endTime)) {
      return res.status(400).json({ error: 'invalid_times' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO availability_blocks (date, start_time, end_time, note)
         VALUES ($1, $2, $3, $4)
         RETURNING id, date, start_time, end_time, note`,
        [date, startTime, endTime, note]
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      if (err.code === CHECK_VIOLATION) {
        return res.status(400).json({ error: 'invalid_times' });
      }
      throw err;
    }
  })
);

adminRouter.delete(
  '/availability/blocks/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_block_id' });
    }

    const { rowCount } = await pool.query('DELETE FROM availability_blocks WHERE id = $1', [id]);
    if (rowCount === 0) {
      return res.status(404).json({ error: 'block_not_found' });
    }
    res.status(204).end();
  })
);

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

// What Mariam notes about a client's allergies: blank is no note, so a
// booking taken without one never hides what an earlier visit recorded.
const readAllergies = (value) => cleanString(value, 500) || null;
const adminBooking = (id) => getBookingWithItems(id, { extraFields: ADMIN_FIELDS });

// GET /api/admin/clients?q — up to 8 earlier clients whose name or phone
// matches, for the booking form to fill in: their
// latest name, their phone, and the allergies their latest booking that
// mentions any gave. Most recent first.
adminRouter.get(
  '/clients',
  asyncHandler(async (req, res) => {
    const q = cleanString(req.query.q, 50);
    if (q.length < 2) return res.json([]);
    // Typed as a name, matched anywhere in the client's name as it's shown —
    // their latest one, not any a booking on their phone ever carried (someone
    // booking for a friend would otherwise make "anna" suggest "Edita"). Typed
    // as digits, anywhere in the phone however it was written (spaces, dashes,
    // a leading +).
    const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const digits = q.replace(/\D/g, '');
    const { rows } = await pool.query(
      `SELECT phone, name, allergies, visits FROM (
         SELECT (array_agg(b.customer_phone ORDER BY b.start_time DESC, b.id DESC))[1] AS phone,
                (array_agg(b.customer_name ORDER BY b.start_time DESC, b.id DESC))[1] AS name,
                (array_agg(b.allergies ORDER BY b.start_time DESC, b.id DESC)
                   FILTER (WHERE b.allergies IS NOT NULL))[1] AS allergies,
                COUNT(*) FILTER (WHERE b.status = 'completed')::int AS visits,
                MAX(b.start_time) AS latest
         FROM bookings b
         GROUP BY ${phoneKey('b.customer_phone')}
       ) c
       WHERE c.name ILIKE $1
          OR ($2 <> '' AND regexp_replace(c.phone, '\\D', '', 'g') LIKE '%' || $2 || '%')
       ORDER BY c.latest DESC
       LIMIT 8`,
      [pattern, digits.length >= 3 ? digits : '']
    );
    res.json(rows);
  })
);

adminRouter.get(
  '/bookings',
  asyncHandler(async (req, res) => {
    const from = isValidDate(req.query.from) ? req.query.from : addDaysToDateStr(todayDateStr(), -30);
    const to = isValidDate(req.query.to) ? req.query.to : addDaysToDateStr(todayDateStr(), 60);
    const status = req.query.status;

    if (status && !BOOKING_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'invalid_status' });
    }

    const rangeStart = localToUtc(from, '00:00');
    const rangeEnd = localToUtc(addDaysToDateStr(to, 1), '00:00');

    const params = [rangeStart, rangeEnd];
    let where = 'b.start_time >= $1 AND b.start_time < $2';
    if (status) {
      params.push(status);
      where += ' AND b.status = $3';
    }

    const { rows } = await pool.query(bookingsQuery({ where, extraFields: ADMIN_FIELDS }), params);
    res.json(rows);
  })
);

// GET /api/admin/return-visits — the "Come back" screen: its settings and
// every client due back — see services/returnReminders.js.
adminRouter.get(
  '/return-visits',
  asyncHandler(async (_req, res) => {
    res.json(await listDueClients());
  })
);

// How long after a visit a client is due back, and whether the bot asks them
// by itself. Each saves on its own, as soon as it's picked.
adminRouter.patch(
  '/return-visits/settings',
  asyncHandler(async (req, res) => {
    const sets = [];
    const values = [];
    if (req.body?.returnAfterDays !== undefined) {
      const days = Number(req.body.returnAfterDays);
      if (!RETURN_AFTER_CHOICES.includes(days)) return res.status(400).json({ error: 'invalid_return_after' });
      values.push(days);
      sets.push(`return_after_days = $${values.length}`);
    }
    if (req.body?.telegramOn !== undefined) {
      if (typeof req.body.telegramOn !== 'boolean') return res.status(400).json({ error: 'invalid_telegram_on' });
      values.push(req.body.telegramOn);
      sets.push(`return_telegram_on = $${values.length}`);
    }
    // The texts as a whole: { visited: { ru, hy, en }, never: { … } }. A text
    // left blank or equal to the default goes back to the default.
    if (req.body?.messages !== undefined) {
      const parsed = readMessages(req.body.messages);
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      values.push(JSON.stringify(parsed.value));
      sets.push(`return_messages = $${values.length}::jsonb`);
    }
    if (sets.length > 0) {
      await pool.query(`UPDATE salon_profile SET ${sets.join(', ')} WHERE id = 1`, values);
    }
    res.json(await getReturnSettings());
  })
);

// Mariam reached a client herself: { contacted: true }, or false to undo.
// :visitId is the client's last visit, as the list gives it.
adminRouter.put(
  '/return-visits/:visitId/contacted',
  asyncHandler(async (req, res) => {
    const visitId = Number(req.params.visitId);
    if (!Number.isInteger(visitId) || typeof req.body?.contacted !== 'boolean') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    if (!(await markContacted(visitId, req.body.contacted))) {
      return res.status(409).json({ error: 'not_changed' });
    }
    res.json({ ok: true });
  })
);

// Mariam's "Remind in Telegram" on one client: the bot sends them the
// come-back message now. :visitId is the client's last visit.
adminRouter.post(
  '/return-visits/:visitId/remind',
  asyncHandler(async (req, res) => {
    const visitId = Number(req.params.visitId);
    if (!Number.isInteger(visitId)) return res.status(400).json({ error: 'invalid_request' });
    const result = await remindNow(visitId);
    if (result === 'sent') return res.json({ ok: true });
    res.status(result === 'failed' ? 502 : 409).json({ error: result });
  })
);

// GET /api/admin/client-base — everyone who has ever booked, one row per phone
// number, with what their bookings say about them: the name they're shown
// under (their latest) and any others they booked under, allergies, visits,
// what a visit usually costs them and their most booked zones. Sorting and
// filtering are the screen's; Mariam's client list is small enough to send
// whole.
adminRouter.get(
  '/client-base',
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      `WITH clients AS (
         SELECT ${phoneKey('customer_phone')} AS phone_key,
                -- Shown as written on their latest booking.
                (array_agg(customer_phone ORDER BY start_time DESC, id DESC))[1] AS phone,
                (array_agg(customer_name ORDER BY start_time DESC, id DESC))[1] AS name,
                array_agg(DISTINCT customer_name) AS names,
                (array_agg(allergies ORDER BY start_time DESC, id DESC) FILTER (WHERE allergies IS NOT NULL))[1] AS allergies,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS visits,
                COUNT(*) FILTER (WHERE status = 'no_show')::int AS no_shows,
                COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancellations,
                COUNT(*) FILTER (WHERE status = 'confirmed' AND start_time > now())::int AS upcoming,
                ROUND(AVG(price_at_booking) FILTER (WHERE status = 'completed'))::int AS average_check,
                COALESCE(SUM(price_at_booking) FILTER (WHERE status = 'completed'), 0)::bigint AS spent,
                MIN(start_time) FILTER (WHERE status = 'completed') AS first_visit,
                MAX(start_time) FILTER (WHERE status = 'completed') AS last_visit,
                MIN(start_time) FILTER (WHERE status = 'confirmed' AND start_time > now()) AS next_visit,
                MIN(created_at) AS client_since,
                bool_or(guest_chat_id IS NOT NULL) AS telegram,
                MAX(start_time) AS latest
         FROM bookings
         GROUP BY 1
       )
       SELECT c.*, COALESCE(z.zones, '[]'::json) AS zones
       FROM clients c
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object('service_id', t.service_id, 'name_en', s.name_en, 'name_ru', s.name_ru,
                                           'name_hy', s.name_hy, 'count', t.n) ORDER BY t.n DESC, t.service_id) AS zones
         FROM (SELECT i.service_id, COUNT(*)::int AS n
               FROM bookings b JOIN booking_items i ON i.booking_id = b.id
               WHERE ${phoneKey('b.customer_phone')} = c.phone_key AND b.status <> 'cancelled'
               GROUP BY i.service_id ORDER BY n DESC, i.service_id LIMIT 3) t
         JOIN services s ON s.id = t.service_id
       ) z ON true
       ORDER BY c.latest DESC`
    );
    res.json(rows.map(({ latest, phone_key, ...row }) => ({ ...row, spent: Number(row.spent) })));
  })
);

// A booking Mariam takes herself — over the phone, or a walk-in she's writing
// down after the fact. Deliberately looser than the guest flow: no 90-minute
// cutoff and no opening-hours check, because she is allowed to squeeze someone
// in early, late, or on a day the salon is normally shut. The one rule that
// still holds is the overlap constraint — two clients can't share a slot — and
// that is enforced by the database, not here.
adminRouter.post(
  '/bookings',
  asyncHandler(async (req, res) => {
    const date = req.body?.date;
    const time = req.body?.time;
    const customerName = cleanString(req.body?.customerName, 100);
    const customerPhone = cleanString(req.body?.customerPhone, 30);
    const status = req.body?.status ?? 'confirmed';

    if (!isValidDate(date) || !isValidTime(time)) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    if (!customerName || !customerPhone) {
      return res.status(400).json({ error: 'missing_customer_details' });
    }
    if (!BOOKING_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'invalid_status' });
    }

    // Mariam may book a zone she has since deactivated — the price list moving
    // on shouldn't stop her recording what she actually did.
    const rawItems = req.body?.items ?? [{ serviceId: req.body?.serviceId, durationMinutes: req.body?.durationMinutes }];
    const resolved = await resolveItems(rawItems, { requireActive: false });
    if (resolved.error) {
      const httpStatus = resolved.error === 'service_not_found' ? 404 : 400;
      return res.status(httpStatus).json({ error: resolved.error });
    }

    const startTime = localToUtc(date, time);
    const endTime = new Date(startTime.getTime() + resolved.totalMinutes * 60_000);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const bookingId = await insertBookingWithItems(client, {
        startTime,
        endTime,
        customerName,
        customerPhone,
        status,
        totalPrice: resolved.totalPrice,
        items: resolved.items,
        allergies: readAllergies(req.body?.allergies),
      });
      await client.query('COMMIT');
      res.status(201).json(await adminBooking(bookingId));
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === EXCLUSION_VIOLATION) {
        return res.status(409).json({ error: 'slot_taken' });
      }
      throw err;
    } finally {
      client.release();
    }
  })
);

// Editing a booking that already exists — a client moves her appointment, adds
// a zone, corrects a phone number. Same latitude as creating one by hand: no
// opening-hours or cutoff check, but the database still refuses an overlap.
// Every field is optional; whatever is left out keeps its current value.
adminRouter.patch(
  '/bookings/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_booking_id' });
    }

    const existing = await getBookingWithItems(id);
    if (!existing) {
      return res.status(404).json({ error: 'booking_not_found' });
    }

    const fields = [];
    const values = [];
    const set = (column, value) => {
      values.push(value);
      fields.push(`${column} = $${values.length}`);
    };

    if (req.body?.customerName !== undefined) {
      const name = cleanString(req.body.customerName, 100);
      if (!name) return res.status(400).json({ error: 'missing_customer_details' });
      set('customer_name', name);
    }
    if (req.body?.customerPhone !== undefined) {
      const phone = cleanString(req.body.customerPhone, 30);
      if (!phone) return res.status(400).json({ error: 'missing_customer_details' });
      set('customer_phone', phone);
    }
    if (req.body?.status !== undefined) {
      if (!BOOKING_STATUSES.includes(req.body.status)) {
        return res.status(400).json({ error: 'invalid_status' });
      }
      set('status', req.body.status);
    }
    if (req.body?.allergies !== undefined) set('allergies', readAllergies(req.body.allergies));

    // Zones and time interact: changing the zones changes how long the visit
    // runs, so the end time is always recomputed from whichever of the two the
    // request touched.
    let resolved = null;
    if (req.body?.items !== undefined) {
      resolved = await resolveItems(req.body.items, { requireActive: false });
      if (resolved.error) {
        const httpStatus = resolved.error === 'service_not_found' ? 404 : 400;
        return res.status(httpStatus).json({ error: resolved.error });
      }
      set('price_at_booking', resolved.totalPrice);
    }

    const movingTime = req.body?.date !== undefined || req.body?.time !== undefined;
    if (movingTime || resolved) {
      const { dateStr, timeStr } = splitLocalDateTime(existing.start_time);
      const date = req.body?.date ?? dateStr;
      const time = req.body?.time ?? timeStr;
      if (!isValidDate(date) || !isValidTime(time)) {
        return res.status(400).json({ error: 'invalid_request' });
      }
      const minutes =
        resolved?.totalMinutes ??
        Math.round((new Date(existing.end_time) - new Date(existing.start_time)) / 60000);
      const startTime = localToUtc(date, time);
      set('start_time', startTime);
      set('end_time', new Date(startTime.getTime() + minutes * 60_000));
    }

    if (fields.length === 0 && !resolved) {
      return res.status(400).json({ error: 'no_fields_to_update' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (fields.length > 0) {
        values.push(id);
        await client.query(
          `UPDATE bookings SET ${fields.join(', ')} WHERE id = $${values.length}`,
          values
        );
      }
      if (resolved) {
        await replaceItems(client, id, resolved.items);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === EXCLUSION_VIOLATION) {
        return res.status(409).json({ error: 'slot_taken' });
      }
      throw err;
    } finally {
      client.release();
    }

    const updated = await adminBooking(id);
    res.json(updated);
    tellGuestAboutChange(existing, updated);
  })
);

// A guest who turned on Telegram reminders hears when Mariam moves or cancels
// their visit — they'd otherwise turn up at the old time. Marking a visit
// completed or a no-show, or changing its zones, isn't news to them.
function tellGuestAboutChange(before, after) {
  if (!after) return;
  if (after.status === 'cancelled' && before.status !== 'cancelled') {
    notifyGuest({ type: 'cancelled', bookingId: after.id });
  } else if (
    after.status === 'confirmed' &&
    new Date(after.start_time).getTime() !== new Date(before.start_time).getTime()
  ) {
    notifyGuest({ type: 'moved', bookingId: after.id, previousStartTime: before.start_time });
  }
}

// Bulk delete, for clearing out cancelled bookings without picking them off one
// at a time. Only cancelled rows can go: a confirmed booking is a commitment and
// a completed one is a line in the financial history, so both are refused here —
// mark a booking cancelled first if it really needs deleting.
adminRouter.delete(
  '/bookings',
  asyncHandler(async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'missing_ids' });
    }
    if (ids.length > 500) {
      return res.status(400).json({ error: 'too_many_ids' });
    }
    const numericIds = ids.map(Number);
    if (numericIds.some((id) => !Number.isInteger(id))) {
      return res.status(400).json({ error: 'invalid_booking_id' });
    }

    const { rows } = await pool.query(
      `DELETE FROM bookings WHERE id = ANY($1::int[]) AND status = 'cancelled'
       RETURNING id`,
      [numericIds]
    );

    // Anything the caller asked for that isn't in the result was either already
    // gone or isn't cancelled — reported back rather than silently ignored.
    const deleted = new Set(rows.map((r) => r.id));
    res.json({
      deleted: deleted.size,
      skipped: numericIds.filter((id) => !deleted.has(id)),
    });
  })
);

adminRouter.patch(
  '/bookings/:id/status',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const status = req.body?.status;

    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_booking_id' });
    }
    if (!BOOKING_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'invalid_status' });
    }

    const { rows: previous } = await pool.query('SELECT status FROM bookings WHERE id = $1', [id]);
    const { rows } = await pool.query(
      `UPDATE bookings SET status = $2 WHERE id = $1
       RETURNING id, status, start_time, end_time`,
      [id, status]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'booking_not_found' });
    }
    res.json(rows[0]);
    if (previous[0]) tellGuestAboutChange({ ...rows[0], status: previous[0].status }, rows[0]);
  })
);

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

adminRouter.get(
  '/expenses',
  asyncHandler(async (req, res) => {
    const from = isValidDate(req.query.from) ? req.query.from : addDaysToDateStr(todayDateStr(), -90);
    const to = isValidDate(req.query.to) ? req.query.to : todayDateStr();
    const category = req.query.category ? cleanString(req.query.category, 100) : null;

    const params = [from, to];
    let query = `SELECT id, category, description, amount_amd, date FROM expenses
                  WHERE date BETWEEN $1 AND $2`;
    if (category) {
      params.push(category);
      query += ` AND category = $3`;
    }
    query += ' ORDER BY date DESC, id DESC';

    const { rows } = await pool.query(query, params);
    res.json(rows);
  })
);

adminRouter.get(
  '/expenses/categories',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT category, MAX(date) AS last_used FROM expenses
       GROUP BY category ORDER BY last_used DESC LIMIT 50`
    );
    res.json(rows.map((r) => r.category));
  })
);

adminRouter.post(
  '/expenses',
  asyncHandler(async (req, res) => {
    const category = cleanString(req.body?.category, 100);
    const description = cleanString(req.body?.description, 300) || null;
    const amount_amd = Number(req.body?.amountAmd);
    const date = req.body?.date;

    if (!category) {
      return res.status(400).json({ error: 'missing_category' });
    }
    if (!Number.isInteger(amount_amd) || amount_amd <= 0) {
      return res.status(400).json({ error: 'invalid_amount' });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: 'invalid_date' });
    }

    const { rows } = await pool.query(
      `INSERT INTO expenses (category, description, amount_amd, date)
       VALUES ($1, $2, $3, $4)
       RETURNING id, category, description, amount_amd, date`,
      [category, description, amount_amd, date]
    );
    res.status(201).json(rows[0]);
  })
);

// An expense is a note to self, not a record anyone else relies on, so a typo
// is corrected or the whole row dropped. Each field is optional; one left out
// keeps its current value.
adminRouter.patch(
  '/expenses/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_expense_id' });
    }

    const fields = [];
    const values = [];

    if (req.body?.category !== undefined) {
      const category = cleanString(req.body.category, 100);
      if (!category) return res.status(400).json({ error: 'missing_category' });
      values.push(category);
      fields.push(`category = $${values.length}`);
    }
    if (req.body?.description !== undefined) {
      values.push(cleanString(req.body.description, 300) || null);
      fields.push(`description = $${values.length}`);
    }
    if (req.body?.amountAmd !== undefined) {
      const amount = Number(req.body.amountAmd);
      if (!Number.isInteger(amount) || amount <= 0) {
        return res.status(400).json({ error: 'invalid_amount' });
      }
      values.push(amount);
      fields.push(`amount_amd = $${values.length}`);
    }
    if (req.body?.date !== undefined) {
      if (!isValidDate(req.body.date)) {
        return res.status(400).json({ error: 'invalid_date' });
      }
      values.push(req.body.date);
      fields.push(`date = $${values.length}`);
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'no_fields_to_update' });
    }

    values.push(id);
    const { rows } = await pool.query(
      `UPDATE expenses SET ${fields.join(', ')} WHERE id = $${values.length}
       RETURNING id, category, description, amount_amd, date`,
      values
    );
    if (!rows[0]) {
      return res.status(404).json({ error: 'expense_not_found' });
    }
    res.json(rows[0]);
  })
);

adminRouter.delete(
  '/expenses/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'invalid_expense_id' });
    }

    const { rowCount } = await pool.query('DELETE FROM expenses WHERE id = $1', [id]);
    if (rowCount === 0) {
      return res.status(404).json({ error: 'expense_not_found' });
    }
    res.status(204).end();
  })
);

// ---------------------------------------------------------------------------
// Financials
// ---------------------------------------------------------------------------

adminRouter.get(
  '/financials',
  asyncHandler(async (req, res) => {
    const today = todayDateStr();
    const from = isValidDate(req.query.from) ? req.query.from : `${today.slice(0, 7)}-01`;
    const to = isValidDate(req.query.to) ? req.query.to : today;

    // Zone names repeat across treatments ("Deep bikini" is both waxing and
    // sugaring), so each row carries its treatment for the dashboard to group by.
    const { rows: incomeByService } = await pool.query(
      `SELECT s.id AS service_id, s.name_en, s.name_ru, s.name_hy,
              c.id AS category_id, c.name_en AS category_name_en,
              c.name_ru AS category_name_ru, c.name_hy AS category_name_hy,
              COALESCE(SUM(i.price_at_booking), 0) AS total, COUNT(i.id) AS count
       FROM booking_items i
       JOIN bookings b ON b.id = i.booking_id
       JOIN services s ON s.id = i.service_id
       JOIN service_categories c ON c.id = s.category_id
       WHERE b.status = 'completed'
         AND (b.start_time AT TIME ZONE '+04:00')::date BETWEEN $1 AND $2
       GROUP BY s.id, c.id
       ORDER BY total DESC`,
      [from, to]
    );

    // One visit covering three zones is one completed booking but three rows
    // above, so the headline count is asked for separately.
    const { rows: completedRows } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM bookings
       WHERE status = 'completed'
         AND (start_time AT TIME ZONE '+04:00')::date BETWEEN $1 AND $2`,
      [from, to]
    );

    const { rows: expensesByCategory } = await pool.query(
      `SELECT category, COALESCE(SUM(amount_amd), 0) AS total, COUNT(*) AS count
       FROM expenses
       WHERE date BETWEEN $1 AND $2
       GROUP BY category
       ORDER BY total DESC`,
      [from, to]
    );

    const byService = incomeByService.map((row) => ({
      ...row,
      total: Number(row.total),
      count: Number(row.count),
    }));
    const byCategory = expensesByCategory.map((row) => ({
      ...row,
      total: Number(row.total),
      count: Number(row.count),
    }));

    const incomeTotal = byService.reduce((sum, row) => sum + row.total, 0);
    const expensesTotal = byCategory.reduce((sum, row) => sum + row.total, 0);
    const bookingsCompleted = completedRows[0].count;

    res.json({
      period: { from, to },
      income: { total: incomeTotal, byService },
      expenses: { total: expensesTotal, byCategory },
      net: incomeTotal - expensesTotal,
      bookingsCompleted,
    });
  })
);
