import { pool } from '../db.js';
import { nowInYerevan } from '../lib/time.js';
import { callTelegramDetailed } from './telegram.js';
import { GUEST_LANGS, guestTelegramEnabled, siteUrl } from './guestNotifications.js';

// Asking clients back once it's been a while since their last visit.
//
// A client is a phone number (there is no clients table). They're due to come
// back when their last completed visit was at least `return_after_days` ago
// (salon_profile, set on the admin's "Come back" screen) and nothing has been
// booked since. Then either:
//
// - they turned on Telegram reminders on some booking, and the bot sends them
//   one message asking them back (if `return_telegram_on`), or
// - they didn't, and they're listed on the "Come back" screen with their
//   contacts so Mariam can reach them herself and mark them contacted.
//
// Either way the mark goes on that last visit (`return_reminded_at` / `_via`),
// so each visit asks a client back once, and their next visit starts afresh.

export const RETURN_AFTER_CHOICES = [14, 21, 30, 45, 60, 90];
const DEFAULT_SETTINGS = { returnAfterDays: 30, telegramOn: true };

export async function getReturnSettings() {
  const { rows } = await pool.query('SELECT return_after_days, return_telegram_on FROM salon_profile WHERE id = 1');
  if (!rows[0]) return DEFAULT_SETTINGS;
  return { returnAfterDays: rows[0].return_after_days, telegramOn: rows[0].return_telegram_on };
}

// Every client due back, one row per phone: their last completed visit, the
// Telegram chat they linked most recently (if any) and whether they've been
// asked back for that visit yet. $1 is return_after_days.
const DUE_CLIENTS = `
  WITH last_visit AS (
    SELECT DISTINCT ON (customer_phone)
           id AS visit_id, customer_phone AS phone, start_time AS last_visit,
           return_reminded_at, return_reminded_via
      FROM bookings
     WHERE status = 'completed'
     ORDER BY customer_phone, start_time DESC, id DESC
  ), chat AS (
    SELECT DISTINCT ON (customer_phone)
           customer_phone AS phone, guest_chat_id AS chat_id, guest_lang
      FROM bookings
     WHERE guest_chat_id IS NOT NULL
     ORDER BY customer_phone, guest_linked_at DESC NULLS LAST, id DESC
  )
  SELECT l.*, c.chat_id, c.guest_lang
    FROM last_visit l
    LEFT JOIN chat c USING (phone)
   WHERE l.last_visit <= now() - make_interval(days => $1::int)
     AND NOT EXISTS (
       SELECT 1 FROM bookings b
        WHERE b.customer_phone = l.phone
          AND b.status = 'confirmed'
          AND b.start_time > l.last_visit
     )`;

// For the admin screen: everyone due back, with what Mariam needs to call or
// write to them — every name they booked under, their phone, what they had
// done last time — and whether and how they've been asked back.
export async function listDueClients() {
  const settings = await getReturnSettings();
  const { rows } = await pool.query(
    `WITH due AS (${DUE_CLIENTS})
     SELECT d.visit_id, d.phone, d.last_visit, d.return_reminded_at AS reminded_at,
            d.return_reminded_via AS reminded_via, d.chat_id IS NOT NULL AS telegram,
            n.name, n.names, n.allergies, n.visits, COALESCE(z.zones, '[]'::json) AS zones
       FROM due d
       JOIN LATERAL (
         SELECT (array_agg(customer_name ORDER BY start_time DESC, id DESC))[1] AS name,
                array_agg(DISTINCT customer_name) AS names,
                (array_agg(allergies ORDER BY start_time DESC, id DESC) FILTER (WHERE allergies IS NOT NULL))[1] AS allergies,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS visits
           FROM bookings WHERE customer_phone = d.phone
       ) n ON true
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object('service_id', s.id, 'name_en', s.name_en, 'name_ru', s.name_ru,
                                           'name_hy', s.name_hy) ORDER BY i.id) AS zones
           FROM booking_items i JOIN services s ON s.id = i.service_id
          WHERE i.booking_id = d.visit_id
       ) z ON true
      ORDER BY d.last_visit DESC`,
    [settings.returnAfterDays]
  );
  // How many clients the bot could write to at all, so an empty "reminded in
  // Telegram" section reads as "nobody due yet", not as broken.
  const { rows: tg } = await pool.query(
    'SELECT COUNT(DISTINCT customer_phone)::int AS n FROM bookings WHERE guest_chat_id IS NOT NULL'
  );
  return { ...settings, telegramAvailable: guestTelegramEnabled(), telegramClients: tg[0].n, clients: rows };
}

// Mariam reached a client herself (or takes that back). Only a client's last
// visit carries the mark, and one the bot already asked about is left alone.
export async function markContacted(visitId, contacted) {
  const { rows } = await pool.query(
    contacted
      ? `UPDATE bookings SET return_reminded_at = now(), return_reminded_via = 'manual'
          WHERE id = $1 AND status = 'completed' AND return_reminded_at IS NULL RETURNING id`
      : `UPDATE bookings SET return_reminded_at = NULL, return_reminded_via = NULL
          WHERE id = $1 AND return_reminded_via = 'manual' RETURNING id`,
    [visitId]
  );
  return Boolean(rows[0]);
}

// ---------------------------------------------------------------------------
// The Telegram message
// ---------------------------------------------------------------------------

const TEXT = {
  en: {
    body: (name, when) =>
      `Hi${name ? `, ${name}` : ''}! 🌸 Your last visit to Mariam's Studio was on ${when} — time to book the next one?`,
    last: 'Last time:',
    book: (site) => `Pick a time that suits you: ${site}`,
    bookBtn: '📅 Book a visit',
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    date: (day, month) => `${day} ${month}`,
  },
  ru: {
    body: (name, when) =>
      `Здравствуйте${name ? `, ${name}` : ''}! 🌸 Ваш последний визит в Студию Мариам был ${when} — пора записаться снова?`,
    last: 'В прошлый раз:',
    book: (site) => `Выберите удобное время: ${site}`,
    bookBtn: '📅 Записаться',
    months: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
    date: (day, month) => `${day} ${month}`,
  },
  hy: {
    body: (name, when) =>
      `Բարև${name ? ` ${name}` : ''}։ 🌸 Մարիամի ստուդիայում ձեր վերջին այցը եղել է ${when}-ին․ ժամանակն է գրանցվել հաջորդի՞ն։`,
    last: 'Նախորդ անգամ՝',
    book: (site) => `Ընտրեք ձեզ հարմար ժամը՝ ${site}`,
    bookBtn: '📅 Գրանցվել',
    months: ['հունվարի', 'փետրվարի', 'մարտի', 'ապրիլի', 'մայիսի', 'հունիսի', 'հուլիսի', 'օգոստոսի', 'սեպտեմբերի', 'հոկտեմբերի', 'նոյեմբերի', 'դեկտեմբերի'],
    date: (day, month) => `${month} ${day}`,
  },
};

// Armenia keeps UTC+4 all year — see lib/time.js.
function localDate(instant, T) {
  const local = new Date(new Date(instant).getTime() + 4 * 60 * 60 * 1000);
  return T.date(local.getUTCDate(), T.months[local.getUTCMonth()]);
}

// A message asking someone back is no reply to anything, so it only goes out
// in the middle of the day.
function isSendingHours() {
  const hour = nowInYerevan().getUTCHours();
  return hour >= 11 && hour < 20;
}

// A client is only asked back by Telegram within two weeks of becoming due:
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

async function sendOne(visitId) {
  const { rows } = await pool.query(
    `SELECT v.id, v.customer_phone AS phone, v.start_time,
            (SELECT customer_name FROM bookings WHERE customer_phone = v.customer_phone
              ORDER BY start_time DESC, id DESC LIMIT 1) AS name,
            c.guest_chat_id AS chat_id, c.guest_lang,
            (SELECT json_agg(json_build_object('en', s.name_en, 'ru', s.name_ru, 'hy', s.name_hy) ORDER BY i.id)
               FROM booking_items i JOIN services s ON s.id = i.service_id WHERE i.booking_id = v.id) AS zones
       FROM bookings v
       LEFT JOIN LATERAL (
         SELECT guest_chat_id, guest_lang FROM bookings
          WHERE customer_phone = v.customer_phone AND guest_chat_id IS NOT NULL
          ORDER BY guest_linked_at DESC NULLS LAST, id DESC LIMIT 1
       ) c ON true
      WHERE v.id = $1`,
    [visitId]
  );
  const visit = rows[0];
  if (!visit?.chat_id) return false;

  const lang = GUEST_LANGS.includes(visit.guest_lang) ? visit.guest_lang : 'ru';
  const T = TEXT[lang];
  const site = siteUrl();
  const zones = (visit.zones ?? []).map((z) => z[lang] || z.ru).filter(Boolean);
  const firstName = String(visit.name ?? '').trim().split(/\s+/)[0];
  const lines = [T.body(firstName, localDate(visit.start_time, T))];
  if (zones.length) lines.push(`${T.last} ${zones.join(', ')}`);
  lines.push(T.book(site));

  const { ok, status } = await callTelegramDetailed('sendMessage', {
    chat_id: visit.chat_id,
    text: lines.join('\n\n'),
    disable_web_page_preview: true,
    // Sent by Mariam's button late in the evening: it arrives without a sound.
    ...(isSendingHours() ? {} : { disable_notification: true }),
    reply_markup: { inline_keyboard: [[{ text: T.bookBtn, url: site }]] },
  });
  if (!ok && status === 403) {
    // Blocked the bot: forget the chat, so they move to Mariam's list.
    await pool.query('UPDATE bookings SET guest_chat_id = NULL WHERE guest_chat_id = $1', [visit.chat_id]);
  }
  return ok;
}

// Mariam's "Remind in Telegram" button on one client: sent straight away,
// whatever the time, the two-week window or the automatic setting. Only a
// client's last visit that nobody has asked back about yet. Returns 'sent',
// 'not_due' (already asked, or not that client's due visit), 'no_telegram' or
// 'failed'.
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
  if (!rows[0]) {
    const { rows: due } = await pool.query(
      `SELECT chat_id FROM (${DUE_CLIENTS}) d WHERE d.visit_id = $2 AND d.return_reminded_at IS NULL`,
      [settings.returnAfterDays, visitId]
    );
    return due[0] ? 'no_telegram' : 'not_due';
  }
  if (await sendOne(visitId)) return 'sent';
  await pool.query(
    'UPDATE bookings SET return_reminded_at = NULL, return_reminded_via = NULL WHERE id = $1',
    [visitId]
  );
  // A client who blocked the bot has just lost their chat (see sendOne).
  const { rows: still } = await pool.query(
    `SELECT chat_id FROM (${DUE_CLIENTS}) d WHERE d.visit_id = $2`,
    [settings.returnAfterDays, visitId]
  );
  return still[0]?.chat_id ? 'failed' : 'no_telegram';
}

// Exported for scripted checks; startReturnReminders is what runs it.
export async function sendReturnReminders() {
  if (!guestTelegramEnabled() || !isSendingHours()) return;
  const settings = await getReturnSettings();
  if (!settings.telegramOn) return;

  for (const id of await claimDue(settings.returnAfterDays)) {
    if (!(await sendOne(id))) {
      // Not sent: handed back, to be tried again or listed for Mariam.
      await pool.query(
        'UPDATE bookings SET return_reminded_at = NULL, return_reminded_via = NULL WHERE id = $1',
        [id]
      );
    }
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
