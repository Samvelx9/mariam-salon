import { pool } from '../db.js';
import { nowInYerevan } from '../lib/time.js';
import { callTelegramDetailed } from './telegram.js';
import { GUEST_LANGS, guestTelegramEnabled, siteUrl } from './guestNotifications.js';

// Asking clients back once it's been a while.
//
// A client is a phone number (there is no clients table). Each client has one
// "reference" booking the rest hangs on:
//
// - their last completed visit, if they ever came; or
// - their latest booking, if they never did and it ended cancelled or as a
//   no-show ("never came").
//
// They're due back when that booking was at least `return_after_days` ago
// (salon_profile, set on the admin's "Come back" screen) and they have no
// booking still ahead. A past booking still marked "confirmed" (Mariam never
// said whether they came) counts for nothing either way; the screen lists
// those for her to mark. Then either:
//
// - they turned on Telegram reminders on some booking, and the bot sends them
//   one message asking them back (if `return_telegram_on`), or
// - they didn't, and they're listed on the "Come back" screen with their
//   contacts so Mariam can reach them herself and mark them contacted.
//
// Either way the mark goes on the reference booking (`return_reminded_at` /
// `_via`), so each one asks a client back once, and a new one starts afresh.
//
// The message is Mariam's to word (salon_profile.return_messages), one text
// for clients who came and one for those who never did, in each language.

export const RETURN_AFTER_CHOICES = [14, 21, 30, 45, 60, 90];
export const MESSAGE_KINDS = ['visited', 'never'];
export const MESSAGE_MAX_LENGTH = 1000;

// The wording Mariam starts from. {name}, {date}, {services} and {link} are
// filled in per client — see renderMessage.
export const DEFAULT_MESSAGES = {
  visited: {
    ru: 'Здравствуйте, {name}! 🌸 Ваш последний визит в Студию Мариам был {date} — пора записаться снова?\n\nВ прошлый раз: {services}\n\nВыберите удобное время: {link}',
    hy: 'Բարև {name}։ 🌸 Մարիամի ստուդիայում ձեր վերջին այցը եղել է {date}-ին․ ժամանակն է գրանցվել հաջորդի՞ն։\n\nՆախորդ անգամ՝ {services}\n\nԸնտրեք ձեզ հարմար ժամը՝ {link}',
    en: "Hi, {name}! 🌸 Your last visit to Mariam's Studio was on {date} — time to book the next one?\n\nLast time: {services}\n\nPick a time that suits you: {link}",
  },
  never: {
    ru: 'Здравствуйте, {name}! 🌸 Мы будем рады видеть вас в Студии Мариам. Хотите записаться на удобное время?\n\nЗаписаться: {link}',
    hy: 'Բարև {name}։ 🌸 Ուրախ կլինենք ձեզ տեսնել Մարիամի ստուդիայում։ Կցանկանա՞ք գրանցվել ձեզ հարմար ժամի։\n\nԳրանցվել՝ {link}',
    en: "Hi, {name}! 🌸 We'd love to see you at Mariam's Studio. Would you like to book a time that suits you?\n\nBook: {link}",
  },
};

const BOOK_BUTTON = { ru: '📅 Записаться', hy: '📅 Գրանցվել', en: '📅 Book a visit' };

const MONTHS = {
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  ru: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
  hy: ['հունվարի', 'փետրվարի', 'մարտի', 'ապրիլի', 'մայիսի', 'հունիսի', 'հուլիսի', 'օգոստոսի', 'սեպտեմբերի', 'հոկտեմբերի', 'նոյեմբերի', 'դեկտեմբերի'],
};

// Armenia keeps UTC+4 all year — see lib/time.js.
function localDate(instant, lang) {
  const local = new Date(new Date(instant).getTime() + 4 * 60 * 60 * 1000);
  const day = local.getUTCDate();
  const month = MONTHS[lang][local.getUTCMonth()];
  return lang === 'hy' ? `${month} ${day}` : `${day} ${month}`;
}

// Fills the placeholders in. A line whose placeholder has nothing to show (a
// visit with no zones on record) is left out rather than sent half empty.
// The admin screen's preview does the same (ReturnVisitsScreen.jsx).
export function renderMessage(template, values) {
  return template
    .split('\n')
    .filter((line) => !/\{(\w+)\}/.test(line) || [...line.matchAll(/\{(\w+)\}/g)].every(([, k]) => !(k in values) || values[k]))
    .map((line) => line.replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Mariam's texts over the defaults: anything she left blank is the default.
function mergeMessages(stored) {
  const out = {};
  for (const kind of MESSAGE_KINDS) {
    out[kind] = {};
    for (const lang of GUEST_LANGS) {
      const own = stored?.[kind]?.[lang];
      out[kind][lang] = typeof own === 'string' && own.trim() ? own : DEFAULT_MESSAGES[kind][lang];
    }
  }
  return out;
}

export async function getReturnSettings() {
  const { rows } = await pool.query(
    'SELECT return_after_days, return_telegram_on, return_messages FROM salon_profile WHERE id = 1'
  );
  const row = rows[0];
  return {
    returnAfterDays: row?.return_after_days ?? 30,
    telegramOn: row?.return_telegram_on ?? true,
    messages: mergeMessages(row?.return_messages),
    defaultMessages: DEFAULT_MESSAGES,
  };
}

// Checks Mariam's texts and keeps only what differs from the default, so a
// better default later reaches every text she never changed. Returns the
// object to store, or { error }.
export function readMessages(input) {
  if (!input || typeof input !== 'object') return { error: 'invalid_messages' };
  const out = {};
  for (const kind of MESSAGE_KINDS) {
    for (const lang of GUEST_LANGS) {
      const value = input[kind]?.[lang];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string') return { error: 'invalid_messages' };
      const text = value.replace(/\r\n/g, '\n').trim();
      if (text.length > MESSAGE_MAX_LENGTH) return { error: 'message_too_long' };
      if (!text || text === DEFAULT_MESSAGES[kind][lang]) continue;
      out[kind] = { ...out[kind], [lang]: text };
    }
  }
  return { value: out };
}

// The same phone is written many ways: Mariam types "77610321", a guest
// "077 610321" or "+374 77 610321", and some carry invisible direction marks
// pasted from a contact card. This SQL expression reduces any of them to one
// key, international digits only, so one client is one client here.
// Armenian numbers without the country code (8 digits, or 9 with a leading 0)
// get 374 in front; a leading 00 is dropped.
function phoneKey(column) {
  const d = `regexp_replace(${column}, '[^0-9]', '', 'g')`;
  return `(CASE
    WHEN ${d} LIKE '00%' THEN substr(${d}, 3)
    WHEN length(${d}) = 9 AND ${d} LIKE '0%' THEN '374' || substr(${d}, 2)
    WHEN length(${d}) = 8 THEN '374' || ${d}
    ELSE ${d} END)`;
}

// Every client due back, one row per client: their reference booking (and
// the phone as written on it), whether they ever came, the Telegram chat
// they linked most recently (if any) and whether they've been asked back
// yet. $1 is return_after_days.
const DUE_CLIENTS = `
  WITH keyed AS (
    SELECT b.*, ${phoneKey('b.customer_phone')} AS phone_key FROM bookings b
  ), ref AS (
    SELECT DISTINCT ON (b.phone_key)
           b.id AS visit_id, b.phone_key, b.customer_phone AS phone, b.start_time AS last_visit,
           b.status = 'completed' AS came, b.status::text AS ref_status,
           b.return_reminded_at, b.return_reminded_via
      FROM keyed b
     WHERE b.status = 'completed'
        OR (b.status IN ('cancelled', 'no_show')
            AND NOT EXISTS (SELECT 1 FROM keyed v WHERE v.phone_key = b.phone_key AND v.status = 'completed'))
     ORDER BY b.phone_key, b.start_time DESC, b.id DESC
  ), chat AS (
    SELECT DISTINCT ON (phone_key)
           phone_key, guest_chat_id AS chat_id, guest_lang
      FROM keyed
     WHERE guest_chat_id IS NOT NULL
     ORDER BY phone_key, guest_linked_at DESC NULLS LAST, id DESC
  )
  SELECT r.*, c.chat_id, c.guest_lang
    FROM ref r
    LEFT JOIN chat c USING (phone_key)
   WHERE r.last_visit <= now() - make_interval(days => $1::int)
     AND NOT EXISTS (
       SELECT 1 FROM keyed b
        WHERE b.phone_key = r.phone_key
          AND b.status = 'confirmed'
          AND b.end_time > now()
     )`;

// Past bookings still marked "confirmed": Mariam never said whether the client
// came. They neither count as a visit nor keep a client off the list (only a
// booking still ahead does), so the screen lists them for her to mark.
export async function listUnmarkedPast() {
  const { rows } = await pool.query(
    `SELECT id, customer_name AS name, customer_phone AS phone, start_time
       FROM bookings
      WHERE status = 'confirmed' AND end_time <= now()
      ORDER BY start_time DESC`
  );
  return rows;
}

// For the admin screen: everyone due back, with what Mariam needs to call or
// write to them — every name they booked under, their phone, what they had
// done (or booked) last time — and whether and how they've been asked back.
export async function listDueClients() {
  const settings = await getReturnSettings();
  const { rows } = await pool.query(
    `WITH due AS (${DUE_CLIENTS})
     SELECT d.visit_id, d.phone, d.last_visit, d.came, d.ref_status,
            d.return_reminded_at AS reminded_at, d.return_reminded_via AS reminded_via,
            d.chat_id IS NOT NULL AS telegram,
            n.name, n.names, n.allergies, n.visits, COALESCE(z.zones, '[]'::json) AS zones
       FROM due d
       JOIN LATERAL (
         SELECT (array_agg(customer_name ORDER BY start_time DESC, id DESC))[1] AS name,
                array_agg(DISTINCT customer_name) AS names,
                (array_agg(allergies ORDER BY start_time DESC, id DESC) FILTER (WHERE allergies IS NOT NULL))[1] AS allergies,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS visits
           FROM bookings WHERE ${phoneKey('customer_phone')} = d.phone_key
       ) n ON true
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object('service_id', s.id, 'name_en', s.name_en, 'name_ru', s.name_ru,
                                           'name_hy', s.name_hy) ORDER BY i.id) AS zones
           FROM booking_items i JOIN services s ON s.id = i.service_id
          WHERE i.booking_id = d.visit_id
       ) z ON true
      ORDER BY d.came DESC, d.last_visit DESC`,
    [settings.returnAfterDays]
  );
  // How many clients the bot could write to at all, so an empty "reminded in
  // Telegram" section reads as "nobody due yet", not as broken.
  const { rows: tg } = await pool.query(
    `SELECT COUNT(DISTINCT ${phoneKey('customer_phone')})::int AS n FROM bookings WHERE guest_chat_id IS NOT NULL`
  );
  return {
    ...settings,
    telegramAvailable: guestTelegramEnabled(),
    telegramClients: tg[0].n,
    clients: rows,
    unmarkedPast: await listUnmarkedPast(),
  };
}

// Mariam reached a client herself (or takes that back). Only a client's
// reference booking while they're due carries the mark, and one the bot
// already asked about is left alone.
export async function markContacted(visitId, contacted) {
  const { returnAfterDays } = await getReturnSettings();
  const { rows } = await pool.query(
    contacted
      ? `UPDATE bookings SET return_reminded_at = now(), return_reminded_via = 'manual'
          WHERE id = $2 AND return_reminded_at IS NULL
            AND id IN (SELECT visit_id FROM (${DUE_CLIENTS}) d)
          RETURNING id`
      : `UPDATE bookings SET return_reminded_at = NULL, return_reminded_via = NULL
          WHERE id = $2 AND return_reminded_via = 'manual' AND $1::int IS NOT NULL RETURNING id`,
    [returnAfterDays, visitId]
  );
  return Boolean(rows[0]);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

// A message asking someone back is no reply to anything, so the automatic
// ones only go out in the middle of the day.
function isSendingHours() {
  const hour = nowInYerevan().getUTCHours();
  return hour >= 11 && hour < 20;
}

// A client is only asked back automatically within two weeks of becoming due:
// someone whose last visit was a year ago shouldn't get "time for the next
// one?" the day this is switched on or the interval is shortened. Those, like
// everyone without Telegram, are on Mariam's list instead.
const TELEGRAM_GRACE_DAYS = 14;

async function claimDue(returnAfterDays) {
  const { rows } = await pool.query(
    `UPDATE bookings SET return_reminded_at = now(), return_reminded_via = 'telegram'
      WHERE return_reminded_at IS NULL
        AND id IN (
          SELECT visit_id FROM (${DUE_CLIENTS}) d
           WHERE d.return_reminded_at IS NULL
             AND d.chat_id IS NOT NULL
             AND d.last_visit > now() - make_interval(days => $1::int + ${TELEGRAM_GRACE_DAYS})
           ORDER BY d.last_visit
           LIMIT 20
        )
      RETURNING id`,
    [returnAfterDays]
  );
  return rows.map((r) => r.id);
}

async function sendOne(visitId, messages) {
  const { rows } = await pool.query(
    `SELECT v.id, v.start_time, v.status = 'completed' AS came,
            (SELECT customer_name FROM bookings
              WHERE ${phoneKey('customer_phone')} = ${phoneKey('v.customer_phone')}
              ORDER BY start_time DESC, id DESC LIMIT 1) AS name,
            c.guest_chat_id AS chat_id, c.guest_lang,
            (SELECT json_agg(json_build_object('en', s.name_en, 'ru', s.name_ru, 'hy', s.name_hy) ORDER BY i.id)
               FROM booking_items i JOIN services s ON s.id = i.service_id WHERE i.booking_id = v.id) AS zones
       FROM bookings v
       LEFT JOIN LATERAL (
         SELECT guest_chat_id, guest_lang FROM bookings
          WHERE ${phoneKey('customer_phone')} = ${phoneKey('v.customer_phone')} AND guest_chat_id IS NOT NULL
          ORDER BY guest_linked_at DESC NULLS LAST, id DESC LIMIT 1
       ) c ON true
      WHERE v.id = $1`,
    [visitId]
  );
  const visit = rows[0];
  if (!visit?.chat_id) return false;

  const lang = GUEST_LANGS.includes(visit.guest_lang) ? visit.guest_lang : 'ru';
  const site = siteUrl();
  const text = renderMessage(messages[visit.came ? 'visited' : 'never'][lang], {
    name: String(visit.name ?? '').trim().split(/\s+/)[0],
    date: localDate(visit.start_time, lang),
    services: (visit.zones ?? []).map((z) => z[lang] || z.ru).filter(Boolean).join(', '),
    link: site,
  });

  const { ok, status } = await callTelegramDetailed('sendMessage', {
    chat_id: visit.chat_id,
    text,
    disable_web_page_preview: true,
    // Sent by Mariam's button late in the evening: it arrives without a sound.
    ...(isSendingHours() ? {} : { disable_notification: true }),
    reply_markup: { inline_keyboard: [[{ text: BOOK_BUTTON[lang], url: site }]] },
  });
  if (!ok && status === 403) {
    // Blocked the bot: forget the chat, so they move to Mariam's list.
    await pool.query('UPDATE bookings SET guest_chat_id = NULL WHERE guest_chat_id = $1', [visit.chat_id]);
  }
  return ok;
}

const unmark = (id) =>
  pool.query('UPDATE bookings SET return_reminded_at = NULL, return_reminded_via = NULL WHERE id = $1', [id]);

// Mariam's "Remind in Telegram" button on one client: sent straight away,
// whatever the time, the two-week window or the automatic setting. Only a
// client due back whom nobody has asked yet. Returns 'sent', 'not_due'
// (already asked, or not due), 'no_telegram' or 'failed'.
export async function remindNow(visitId) {
  if (!guestTelegramEnabled()) return 'no_telegram';
  const settings = await getReturnSettings();
  const { rows } = await pool.query(
    `UPDATE bookings SET return_reminded_at = now(), return_reminded_via = 'telegram'
      WHERE id = $2 AND return_reminded_at IS NULL
        AND id IN (SELECT visit_id FROM (${DUE_CLIENTS}) d WHERE d.chat_id IS NOT NULL)
      RETURNING id`,
    [settings.returnAfterDays, visitId]
  );
  const stillDue = async () =>
    (
      await pool.query(`SELECT chat_id, return_reminded_at FROM (${DUE_CLIENTS}) d WHERE d.visit_id = $2`, [
        settings.returnAfterDays,
        visitId,
      ])
    ).rows[0];

  if (!rows[0]) {
    const due = await stillDue();
    return due && !due.return_reminded_at ? 'no_telegram' : 'not_due';
  }
  if (await sendOne(visitId, settings.messages)) return 'sent';
  await unmark(visitId);
  // A client who blocked the bot has just lost their chat (see sendOne).
  return (await stillDue())?.chat_id ? 'failed' : 'no_telegram';
}

// Exported for scripted checks; startReturnReminders is what runs it.
export async function sendReturnReminders() {
  if (!guestTelegramEnabled() || !isSendingHours()) return;
  const settings = await getReturnSettings();
  if (!settings.telegramOn) return;

  for (const id of await claimDue(settings.returnAfterDays)) {
    // Not sent: handed back, to be tried again or listed for Mariam.
    if (!(await sendOne(id, settings.messages))) await unmark(id);
  }
}

// Every ten minutes, reading the database rather than keeping timers, like the
// visit reminders. A Telegram outage only means another try next time.
const CHECK_EVERY_MS = 10 * 60_000;

export function startReturnReminders() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sendReturnReminders();
    } catch (err) {
      console.error('Return reminder check failed:', err.message);
    } finally {
      running = false;
    }
  };
  setInterval(tick, CHECK_EVERY_MS);
  tick();
}
