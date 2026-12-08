import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { pluralize } from '../i18n.js';
import { splitYerevanDateTime } from 'salon-shared/time';

// Clients due back (GET /admin/return-visits — see
// server/src/services/returnReminders.js): their last visit — or, for a client
// who never came, their last booking — was longer ago than the setting at the
// top and they haven't booked since. Those with
// Telegram reminders are messaged by the bot; everyone else is listed with
// their contacts for Mariam to reach herself, then mark as contacted.

// The same list the server accepts (RETURN_AFTER_CHOICES).
const AFTER_CHOICES = [14, 21, 30, 45, 60, 90];

function pad(n) {
  return String(n).padStart(2, '0');
}
function shortDate(iso) {
  const { dateObj } = splitYerevanDateTime(iso);
  return `${pad(dateObj.getDate())}.${pad(dateObj.getMonth() + 1)}.${dateObj.getFullYear()}`;
}
const daysSince = (iso) => Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);

// Guests type their phone however they like; WhatsApp and Viber need it in
// international form. Armenian numbers are written "077 123456" (leading 0)
// or "77 123456" — both become 374…
function internationalDigits(phone) {
  const digits = phone.replace(/\D/g, '');
  if (phone.trim().startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.length === 9 && digits.startsWith('0')) return `374${digits.slice(1)}`;
  if (digits.length === 8) return `374${digits}`;
  return digits;
}

export default function ReturnVisitsScreen({ T, lang, onAuthError, onBookClient }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busyId, setBusyId] = useState(null);
  // What happened to the last "Remind in Telegram": { visitId, ok, code }.
  const [flash, setFlash] = useState(null);

  const load = () =>
    api
      .getReturnVisits()
      .then((d) => {
        setData(d);
        setError(false);
      })
      .catch((err) => {
        if (!onAuthError(err)) setError(true);
      });

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveSettings(fields) {
    setSaving(true);
    setSaved(false);
    try {
      await api.updateReturnSettings(fields);
      // The interval changes who's due, so the list is read again.
      await load();
      setSaved(true);
    } catch (err) {
      if (!onAuthError(err)) setError(true);
    } finally {
      setSaving(false);
    }
  }

  async function setContacted(client, contacted) {
    setBusyId(client.visit_id);
    try {
      await api.setContacted(client.visit_id, contacted);
    } catch (err) {
      if (onAuthError(err)) return;
      // A 409 means someone (or the bot) got there first: the reload shows it.
    } finally {
      await load();
      setBusyId(null);
    }
  }

  async function remindNow(client) {
    setBusyId(client.visit_id);
    setFlash(null);
    try {
      await api.remindNow(client.visit_id);
      setFlash({ visitId: client.visit_id, ok: true });
    } catch (err) {
      if (onAuthError(err)) return;
      setFlash({ visitId: client.visit_id, ok: false, code: err.code });
    } finally {
      await load();
      setBusyId(null);
    }
  }

  const flashText = (f) =>
    f.ok
      ? T.comeBackRemindSent
      : f.code === 'no_telegram'
        ? T.comeBackRemindNoTelegram
        : f.code === 'not_due'
          ? T.comeBackRemindNotDue
          : T.comeBackRemindFailed;

  const muted = { margin: 0, fontSize: 13, color: 'var(--muted)' };

  if (!data) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <h2 style={{ fontSize: 22, fontWeight: 500 }}>{T.comeBackTitle}</h2>
        {error ? <p role="alert" style={{ ...muted, color: 'var(--terracotta)' }}>{T.genericError}</p> : <p style={muted}>{T.loading}</p>}
      </div>
    );
  }

  const toContact = data.clients.filter((c) => !c.reminded_at);
  const contacted = data.clients.filter((c) => c.reminded_via === 'manual');
  const viaTelegram = data.clients.filter((c) => c.reminded_via === 'telegram');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <h2 style={{ fontSize: 22, fontWeight: 500 }}>{T.comeBackTitle}</h2>
        <p style={muted}>{T.comeBackIntro(data.returnAfterDays)}</p>
      </div>

      <MessageEditor T={T} lang={lang} data={data} onAuthError={onAuthError} sampleClients={data.clients} />

      <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h3 style={{ fontSize: 16, fontWeight: 600 }}>{T.comeBackSettings}</h3>
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', alignItems: 'center', gap: '10px 12px', fontSize: 14, maxWidth: 560 }}>
            <label htmlFor="return-after">{T.comeBackAfterLabel}</label>
            <select
              id="return-after"
              className="field-input"
              value={data.returnAfterDays}
              disabled={saving}
              onChange={(e) => saveSettings({ returnAfterDays: Number(e.target.value) })}
            >
              {AFTER_CHOICES.map((d) => (
                <option key={d} value={d}>{T.comeBackAfterChoice(d)}</option>
              ))}
            </select>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={data.telegramOn}
              disabled={saving}
              onChange={(e) => saveSettings({ telegramOn: e.target.checked })}
            />
            {T.comeBackTelegramLabel}
          </label>
          {saved && <span role="status" style={{ fontSize: 13, color: 'var(--sage)' }}>{T.profileSaved}</span>}
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>
            {data.telegramAvailable ? T.comeBackTelegramHint : T.comeBackTelegramUnavailable}
          </p>
        </div>
      </section>

      {error && <p role="alert" style={{ ...muted, color: 'var(--terracotta)' }}>{T.genericError}</p>}

      {data.unmarkedPast.length > 0 && <UnmarkedPast T={T} bookings={data.unmarkedPast} />}

      <ClientList
        title={T.comeBackToContact}
        empty={T.comeBackToContactNone}
        clients={toContact}
        T={T}
        lang={lang}
        action={(c) => (
          <>
            {c.telegram && data.telegramAvailable && (
              <button className="btn-primary" style={{ padding: '6px 14px', whiteSpace: 'nowrap' }} disabled={busyId === c.visit_id} onClick={() => remindNow(c)}>
                {T.comeBackRemindNow}
              </button>
            )}
            <button
              className={c.telegram && data.telegramAvailable ? 'btn-outline' : 'btn-primary'}
              style={{ padding: '6px 14px', whiteSpace: 'nowrap' }}
              disabled={busyId === c.visit_id}
              onClick={() => setContacted(c, true)}
            >
              {T.comeBackMarkContacted}
            </button>
          </>
        )}
        flash={flash}
        flashText={flashText}
        onBookClient={onBookClient}
      />

      {contacted.length > 0 && (
        <ClientList
          title={T.comeBackContacted}
          clients={contacted}
          T={T}
          lang={lang}
          note={(c) => T.comeBackContactedOn(shortDate(c.reminded_at))}
          action={(c) => (
            <button className="btn-outline" style={{ padding: '6px 14px' }} disabled={busyId === c.visit_id} onClick={() => setContacted(c, false)}>
              {T.comeBackUndo}
            </button>
          )}
          onBookClient={onBookClient}
        />
      )}

      {/* Always shown, so "nobody yet" reads as nobody yet, not as missing. */}
      <ClientList
        title={T.comeBackRemindedTelegram}
        empty={
          data.telegramAvailable
            ? T.comeBackRemindedNone(data.telegramClients, data.returnAfterDays)
            : T.comeBackTelegramUnavailable
        }
        clients={viaTelegram}
        T={T}
        lang={lang}
        note={(c) => T.comeBackRemindedOn(shortDate(c.reminded_at))}
        flash={flash}
        flashText={flashText}
        onBookClient={onBookClient}
      />
    </div>
  );
}

function ClientList({ title, empty, clients, T, lang, action, note, flash, flashText, onBookClient }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <h3 style={{ fontSize: 16, fontWeight: 600 }}>
        {title} <span style={{ fontWeight: 400, color: 'var(--muted)', fontSize: 14 }}>· {clients.length} {pluralize(clients.length, lang, 'clients')}</span>
      </h3>
      {clients.length === 0 ? (
        <p className="card" style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>{empty}</p>
      ) : (
        <ul style={{ display: 'flex', flexDirection: 'column', gap: 10, margin: 0, padding: 0 }}>
          {clients.map((c) => (
            <ClientCard
              key={c.phone}
              c={c}
              T={T}
              lang={lang}
              action={action}
              note={note}
              message={flash?.visitId === c.visit_id ? { ok: flash.ok, text: flashText(flash) } : null}
              onBookClient={onBookClient}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function ClientCard({ c, T, lang, action, note, message, onBookClient }) {
  const others = c.names.filter((n) => n !== c.name);
  const intl = internationalDigits(c.phone);
  const small = { fontSize: 12.5, color: 'var(--muted)' };
  const link = { fontSize: 13, fontWeight: 600, color: 'var(--sage)', textDecoration: 'none', whiteSpace: 'nowrap' };
  const zones = c.zones.map((z) => z[`name_${lang}`] || z.name_ru).filter(Boolean);

  return (
    <li className="card" style={{ listStyle: 'none', display: 'flex', flexWrap: 'wrap', gap: '12px 20px', alignItems: 'flex-start', padding: 14 }}>
      <div style={{ flex: '1 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <strong style={{ fontSize: 15, fontWeight: 600 }}>{c.name}</strong>
        {others.length > 0 && <span style={small}>{T.alsoBookedAs} {others.join(', ')}</span>}
        <span style={{ fontSize: 14, fontVariantNumeric: 'tabular-nums' }}>{c.phone}</span>
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', marginTop: 2 }}>
          <a style={link} href={`tel:${c.phone.replace(/[^\d+]/g, '')}`}>📞 {T.comeBackCall}</a>
          <a style={link} href={`https://wa.me/${intl}`} target="_blank" rel="noreferrer">WhatsApp</a>
          <a style={link} href={`viber://chat?number=%2B${intl}`}>Viber</a>
          <a style={link} href={`https://t.me/+${intl}`} target="_blank" rel="noreferrer">Telegram</a>
        </span>
        {c.allergies && <span style={{ fontSize: 13, color: 'var(--status-off)', fontWeight: 600 }}>⚠ {c.allergies}</span>}
      </div>
      <div style={{ flex: '1 1 220px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13.5 }}>
        {c.came ? (
          <>
            <span>
              {T.comeBackLastVisit}: <strong style={{ fontWeight: 600 }}>{shortDate(c.last_visit)}</strong>{' '}
              <span style={small}>({T.comeBackDaysAgo(daysSince(c.last_visit))})</span>
            </span>
            {zones.length > 0 && <span style={small}>{T.comeBackLastZones} {zones.join(', ')}</span>}
            <span style={small}>{T.comeBackVisits(c.visits)}</span>
          </>
        ) : (
          <>
            <strong style={{ fontWeight: 600, color: 'var(--terracotta)' }}>{T.comeBackNeverCame}</strong>
            <span>
              {T.comeBackLastBooking}: <strong style={{ fontWeight: 600 }}>{shortDate(c.last_visit)}</strong>{' '}
              <span style={small}>
                ({c.ref_status === 'no_show' ? T.comeBackStatusNoShow : T.comeBackStatusCancelled},{' '}
                {T.comeBackDaysAgo(daysSince(c.last_visit))})
              </span>
            </span>
            {zones.length > 0 && <span style={small}>{T.comeBackBookedZones} {zones.join(', ')}</span>}
          </>
        )}
        {note && <span style={small}>{note(c)}</span>}
        {!c.reminded_at && c.telegram && <span style={small}>{T.comeBackTelegramNote}</span>}
        {message && (
          <span role="status" style={{ fontSize: 13, fontWeight: 600, color: message.ok ? 'var(--sage)' : 'var(--terracotta)' }}>
            {message.text}
          </span>
        )}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {action?.(c)}
        <button className="btn-outline" style={{ padding: '6px 14px' }} onClick={() => onBookClient(c)}>
          {T.bookClientBtn}
        </button>
      </div>
    </li>
  );
}

// The message the bot sends, in Mariam's words: one text for clients who came
// and one for those who never did, in each language a guest can book in.
// Saved together with the button; a text left blank goes back to the default.
const MESSAGE_LANGS = ['ru', 'hy', 'en'];
const MESSAGE_LANG_LABEL = { ru: 'Русский', hy: 'Հայերեն', en: 'English' };
const MAX_LENGTH = 1000; // MESSAGE_MAX_LENGTH on the server

// The server's renderMessage (services/returnReminders.js), for the preview:
// a line whose placeholder has nothing to show is left out.
function renderMessage(template, values) {
  return template
    .split('\n')
    .filter((line) => [...line.matchAll(/\{(\w+)\}/g)].every(([, k]) => !(k in values) || values[k]))
    .map((line) => line.replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function MessageEditor({ T, lang, data, onAuthError, sampleClients }) {
  const [messageLang, setMessageLang] = useState(MESSAGE_LANGS.includes(lang) ? lang : 'ru');
  const [draft, setDraft] = useState(data.messages);
  const [saved, setSaved] = useState(data.messages);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState(null); // 'profileSaved' | 'genericError'

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const tooLong = MESSAGE_LANGS.some((l) => draft.visited[l].length > MAX_LENGTH || draft.never[l].length > MAX_LENGTH);

  const edit = (kind, value) => {
    setStatus(null);
    setDraft((d) => ({ ...d, [kind]: { ...d[kind], [messageLang]: value } }));
  };

  async function save() {
    setSaving(true);
    setStatus(null);
    try {
      const result = await api.updateReturnSettings({ messages: draft });
      setDraft(result.messages);
      setSaved(result.messages);
      setStatus('profileSaved');
    } catch (err) {
      if (!onAuthError(err)) setStatus('genericError');
    } finally {
      setSaving(false);
    }
  }

  // The preview uses a real client from the list where there is one.
  const sampleFor = (kind) => {
    const c = sampleClients.find((x) => x.came === (kind === 'visited'));
    const when = c ? new Date(c.last_visit) : new Date(Date.now() - 30 * 86_400_000);
    const services = c ? c.zones.map((z) => z[`name_${messageLang}`] || z.name_ru).filter(Boolean).join(', ') : '';
    return {
      name: c ? c.name.trim().split(/\s+/)[0] : T.comeBackSampleName,
      date: new Intl.DateTimeFormat(messageLang, { day: 'numeric', month: 'long', timeZone: 'Asia/Yerevan' }).format(when),
      services: services || (kind === 'visited' ? T.comeBackSampleServices : ''),
      link: 'https://mariambeauty.skin',
    };
  };

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <h3 style={{ fontSize: 16, fontWeight: 600 }}>{T.comeBackMessageTitle}</h3>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>{T.comeBackMessageHint}</p>
        <div role="tablist" aria-label={T.comeBackMessageTitle} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {MESSAGE_LANGS.map((l) => (
            <button
              key={l}
              role="tab"
              aria-selected={messageLang === l}
              className={messageLang === l ? 'btn-primary' : 'btn-outline'}
              style={{ padding: '5px 14px' }}
              onClick={() => setMessageLang(l)}
            >
              {MESSAGE_LANG_LABEL[l]}
            </button>
          ))}
        </div>
        {['visited', 'never'].map((kind) => {
          const value = draft[kind][messageLang];
          const isDefault = value.trim() === data.defaultMessages[kind][messageLang];
          const id = `return-message-${kind}`;
          return (
            <div key={kind} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <label htmlFor={id} style={{ fontSize: 14, fontWeight: 600 }}>
                  {kind === 'visited' ? T.comeBackMessageVisited : T.comeBackMessageNever}
                </label>
                <textarea
                  id={id}
                  className="field-input"
                  rows={7}
                  value={value}
                  onChange={(e) => edit(kind, e.target.value)}
                  style={{ resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.45 }}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                  <button
                    type="button"
                    className="btn-outline"
                    style={{ padding: '4px 12px', fontSize: 12.5 }}
                    disabled={isDefault}
                    onClick={() => edit(kind, data.defaultMessages[kind][messageLang])}
                  >
                    {T.comeBackMessageReset}
                  </button>
                  <span style={{ color: value.length > MAX_LENGTH ? 'var(--terracotta)' : 'var(--muted)' }}>
                    {value.length} / {MAX_LENGTH}
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{T.comeBackMessagePreview}</span>
                <div
                  style={{
                    whiteSpace: 'pre-wrap',
                    fontSize: 13.5,
                    lineHeight: 1.45,
                    padding: '10px 12px',
                    borderRadius: 12,
                    background: 'var(--sage-light)',
                    border: '1px solid var(--line)',
                  }}
                >
                  {renderMessage(value.trim() || data.defaultMessages[kind][messageLang], sampleFor(kind))}
                </div>
              </div>
            </div>
          );
        })}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button className="btn-primary" disabled={!dirty || saving || tooLong} onClick={save}>
            {T.comeBackMessageSave}
          </button>
          {dirty && !status && <span style={{ fontSize: 13, color: 'var(--muted)' }}>{T.comeBackMessageUnsaved}</span>}
          {status && (
            <span role="status" style={{ fontSize: 13, color: status === 'profileSaved' ? 'var(--sage)' : 'var(--terracotta)' }}>
              {T[status]}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

// Past bookings nobody marked as finished or no-show. Until they are, a
// client is judged by their last visit that is marked, so the list may call
// someone overdue who in fact came. Each opens its day on the Bookings
// screen, where the status is changed.
function UnmarkedPast({ T, bookings }) {
  const dayOf = (iso) => {
    const { dateObj } = splitYerevanDateTime(iso);
    return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
  };
  return (
    <details
      className="card"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, borderLeft: '3px solid var(--status-confirmed)' }}
    >
      <summary style={{ cursor: 'pointer', fontSize: 14, fontWeight: 600 }}>
        ⚠ {T.comeBackUnmarkedTitle(bookings.length)}
      </summary>
      <p style={{ margin: '8px 0', fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>{T.comeBackUnmarkedHint}</p>
      <ul style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
        {bookings.map((b) => {
          const day = dayOf(b.start_time);
          return (
            <li key={b.id} style={{ listStyle: 'none', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'baseline', fontSize: 13.5 }}>
              <span style={{ fontVariantNumeric: 'tabular-nums', minWidth: 84 }}>{shortDate(b.start_time)}</span>
              <strong style={{ fontWeight: 600 }}>{b.name}</strong>
              <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{b.phone}</span>
              <a
                href={`#bookings?view=month&month=${day.slice(0, 7)}&day=${day}`}
                style={{ fontSize: 13, fontWeight: 600, color: 'var(--sage)', textDecoration: 'none' }}
              >
                {T.comeBackUnmarkedOpen} →
              </a>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
