import { useEffect, useState } from 'react';
import { api, ApiError } from '../api.js';
import { formatPrice, formatDate, pluralize, WEEKDAY_SHORT, MONTH_FULL } from '../i18n.js';
import { splitYerevanDateTime } from 'salon-shared/time';
import { DURATION_CHOICES, MIN_BOOKING_MINUTES, formatDuration } from 'salon-shared/booking';
import { isDateStr, isMonthStr, routeParam, setRouteParams } from '../route.js';
import ConfirmInline from './ConfirmInline.jsx';
import DayTimeline, { parseDate } from './DayTimeline.jsx';

// Today in Yerevan — not the browser's or UTC's date, which differ from
// Mariam's around midnight.
function todayStr() {
  const { dateObj } = splitYerevanDateTime(new Date().toISOString());
  return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
}
function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}
function pad(n) {
  return String(n).padStart(2, '0');
}
function monthStart(year, month) {
  return `${year}-${pad(month)}-01`;
}
function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}
// The calendar runs Monday-first, the way a wall calendar does here; the
// weekday tables are Sunday-first (matching Postgres' day_of_week), so this
// maps a column index onto them.
const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];

// The Monday of the week a date falls in — the week view is that week.
function weekStart(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(dateStr, -((weekday + 6) % 7));
}

// A booking's Yerevan calendar day as 'YYYY-MM-DD' — the same key the day
// cells and the day list are grouped by.
function dateKeyOf(booking) {
  const { dateObj } = splitYerevanDateTime(booking.start_time);
  return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
}

const STATUS_KEY = {
  confirmed: 'statusConfirmed',
  completed: 'statusCompleted',
  cancelled: 'statusCancelled',
  no_show: 'statusNoShow',
};
// The same colours the week view gives each status (index.css).
const STATUS_COLOR = {
  confirmed: 'var(--status-confirmed)',
  completed: 'var(--status-done)',
  cancelled: 'var(--status-off)',
  no_show: 'var(--status-off)',
};

const EMPTY_BOOKING_FORM = {
  // Each entry is { serviceId, durationMinutes } — the length only matters for
  // a zone whose treatment is priced by the hour.
  items: [],
  date: '',
  time: '10:00',
  customerName: '',
  customerPhone: '',
  allergies: '',
  // What the client's earlier visits recorded, offered when `allergies` is
  // blank or says something else.
  knownAllergies: '',
  status: 'confirmed',
};

export default function BookingsScreen({ T, lang, onAuthError, bookingDraft, clearBookingDraft }) {
  // The calendar position starts from the URL, so a reload reopens the same
  // month, day and filter — see route.js.
  // The week first: what's on now, a column per day. 'week' | 'month' | 'year'.
  const [view, setView] = useState(() => routeParam('view', (v) => v === 'year' || v === 'month', 'week'));
  const [cursor, setCursor] = useState(() => routeParam('month', isMonthStr, todayStr().slice(0, 7)) + '-01');
  const [selectedDate, setSelectedDate] = useState(() =>
    routeParam('day', (d) => isDateStr(d) && d.slice(0, 7) === cursor.slice(0, 7), todayStr())
  );
  const [selectedMonth, setSelectedMonth] = useState(() => Number(cursor.slice(5, 7)));
  const [statusFilter, setStatusFilter] = useState(() => routeParam('status', (v) => v in STATUS_KEY, ''));
  const [bookings, setBookings] = useState([]);
  const [services, setServices] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // null when the form is closed, 'new' when adding, or the id being edited.
  const [editingBookingId, setEditingBookingId] = useState(null);
  const [bookingForm, setBookingForm] = useState(EMPTY_BOOKING_FORM);
  const [savingBooking, setSavingBooking] = useState(false);

  const year = Number(cursor.slice(0, 4));
  const month = Number(cursor.slice(5, 7));

  // Filtering to cancelled is the clean-up view: a flat list spanning a year
  // either side, where a backlog can be cleared in one pass instead of month
  // by month. Every other filter shows the calendar.
  const cleanupView = statusFilter === 'cancelled';
  const range = cleanupView
    ? { from: addDays(todayStr(), -365), to: addDays(todayStr(), 365) }
    : view === 'year'
      ? { from: monthStart(year, 1), to: `${year}-12-31` }
      : view === 'week'
        ? { from: weekStart(selectedDate), to: addDays(weekStart(selectedDate), 6) }
        : { from: monthStart(year, month), to: `${year}-${pad(month)}-${daysInMonth(year, month)}` };

  async function load() {
    setLoading(true);
    try {
      const data = await api.getBookings({ from: range.from, to: range.to, status: statusFilter || undefined });
      setBookings(data);
      // Anything that just left the view can't stay selected.
      setSelected((prev) => {
        const visible = new Set(data.map((b) => b.id));
        return new Set([...prev].filter((id) => visible.has(id)));
      });
    } catch (err) {
      if (!onAuthError(err)) setError('genericError');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range.from, range.to, statusFilter]);

  useEffect(() => {
    const today = todayStr();
    setRouteParams({
      view: view === 'week' ? null : view,
      month: cursor.slice(0, 7) === today.slice(0, 7) ? null : cursor.slice(0, 7),
      day: selectedDate === today ? null : selectedDate,
      status: statusFilter,
    });
  }, [view, cursor, selectedDate, statusFilter]);

  // The price list only matters for the "add booking" form, so it's fetched
  // once rather than on every month change.
  useEffect(() => {
    (async () => {
      try {
        const [serviceRows, categoryRows] = await Promise.all([api.getServices(), api.getCategories()]);
        setServices(serviceRows.filter((s) => s.is_active));
        setCategories(categoryRows);
      } catch (err) {
        onAuthError(err);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The week's columns, each with its weekday's hours and its day's blocks, so
  // time off is drawn hatched.
  const weekDates = Array.from({ length: 7 }, (_, i) => addDays(weekStart(selectedDate), i));
  const [availability, setAvailability] = useState(null);
  useEffect(() => {
    if (view !== 'week') return;
    let cancelled = false;
    Promise.all([api.getWeeklyHours(), api.getBlocks(range.from, range.to)])
      .then(([hours, blocks]) => !cancelled && setAvailability({ hours, blocks }))
      .catch((err) => !cancelled && onAuthError(err));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, range.from, range.to]);
  const weekColumns = weekDates.map((d) => ({
    key: d,
    masterId: null,
    date: d,
    label: `${WEEKDAY_SHORT[lang][parseDate(d).getDay()]} ${parseDate(d).getDate()}`,
    selected: d === selectedDate,
    hours: availability?.hours.find((h) => h.day_of_week === parseDate(d).getDay()) ?? null,
    blocks: availability?.blocks.filter((b) => b.date === d) ?? [],
  }));

  // Opens a day: the list under the calendar, and the week it's in.
  function openDay(d) {
    setConfirming(false);
    setCursor(d.slice(0, 7) + '-01');
    setSelectedMonth(Number(d.slice(5, 7)));
    setSelectedDate(d);
  }

  // A booking dropped in the week view: a new day and time. The database still
  // refuses an overlap the screen didn't foresee.
  async function moveBooking(booking, { time, date }) {
    setError(null);
    try {
      await api.updateBooking(booking.id, { date, time });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'slot_taken') setError('slotTakenError');
      else if (!onAuthError(err)) setError('genericError');
    }
    await load();
  }

  async function changeStatus(id, status) {
    try {
      await api.updateBookingStatus(id, status);
      await load();
    } catch (err) {
      if (!onAuthError(err)) setError('genericError');
    }
  }

  const byDate = new Map();
  for (const b of bookings) {
    const key = dateKeyOf(b);
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key).push(b);
  }
  const sortByTime = (rows) => [...rows].sort((a, b) => new Date(a.start_time) - new Date(b.start_time));

  // What the list under the grid — and the delete controls with it — acts on:
  // the clean-up list, the open month in year view, or the open day.
  const monthPrefix = `${year}-${pad(selectedMonth)}-`;
  const listed = cleanupView
    ? sortByTime(bookings)
    : view === 'year'
      ? sortByTime(bookings.filter((b) => dateKeyOf(b).startsWith(monthPrefix)))
      : sortByTime(byDate.get(selectedDate) || []);
  const cancelledListed = listed.filter((b) => b.status === 'cancelled');
  const allCancelledSelected = cancelledListed.length > 0 && cancelledListed.every((b) => selected.has(b.id));

  function toggleOne(id) {
    setConfirming(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllCancelled() {
    setConfirming(false);
    setSelected(allCancelledSelected ? new Set() : new Set(cancelledListed.map((b) => b.id)));
  }

  async function deleteSelected() {
    if (selected.size === 0) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteBookings([...selected]);
      setSelected(new Set());
      setConfirming(false);
      await load();
    } catch (err) {
      if (!onAuthError(err)) setError('genericError');
    } finally {
      setDeleting(false);
    }
  }

  // A client sent over from the Clients screen: the form opens with them in it.
  useEffect(() => {
    if (!bookingDraft) return;
    openAddBooking({ client: bookingDraft });
    clearBookingDraft();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // `prefill` comes from free time clicked in the week view, or from "Book" on
  // the Clients screen (that client).
  function openAddBooking(prefill = {}) {
    const client = prefill.client;
    setBookingForm({
      ...EMPTY_BOOKING_FORM,
      items: [],
      date: prefill.date ?? (cleanupView ? todayStr() : selectedDate || todayStr()),
      ...(prefill.time ? { time: prefill.time } : {}),
      ...(client
        ? {
            customerName: client.name,
            customerPhone: client.phone,
            allergies: client.allergies ?? '',
            knownAllergies: client.allergies ?? '',
          }
        : {}),
    });
    setError(null);
    setEditingBookingId('new');
  }

  // Editing starts from what the booking actually is, zones and all, so saving
  // without touching anything changes nothing.
  function openEditBooking(booking) {
    const { dateObj, time } = splitYerevanDateTime(booking.start_time);
    // The form opens in that day's list, so that day is the one open.
    if (!cleanupView && view !== 'year') openDay(dateKeyOf(booking));
    setBookingForm({
      items: (booking.items ?? []).map((item) => ({
        serviceId: String(item.service_id),
        durationMinutes: String(item.duration_minutes),
      })),
      date: `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`,
      time,
      customerName: booking.customer_name,
      customerPhone: booking.customer_phone,
      allergies: booking.allergies ?? '',
      knownAllergies: booking.known_allergies ?? '',
      status: booking.status,
    });
    setError(null);
    setEditingBookingId(booking.id);
    // Opened from the week view, the form is down in the list: bring it up.
    requestAnimationFrame(() => {
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      document.getElementById(`booking-${booking.id}`)?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
    });
  }

  async function saveBooking() {
    const payload = {
      items: bookingForm.items.map((item) => ({
        serviceId: Number(item.serviceId),
        durationMinutes: Number(item.durationMinutes) || MIN_BOOKING_MINUTES,
      })),
      date: bookingForm.date,
      time: bookingForm.time,
      customerName: bookingForm.customerName.trim(),
      customerPhone: bookingForm.customerPhone.trim(),
      allergies: bookingForm.allergies.trim(),
      status: bookingForm.status,
    };
    if (
      payload.items.length === 0 ||
      !payload.date ||
      !payload.time ||
      !payload.customerName ||
      !payload.customerPhone
    ) {
      setError('missingBookingFields');
      return;
    }

    setSavingBooking(true);
    setError(null);
    try {
      if (editingBookingId === 'new') {
        await api.createBooking(payload);
        // Jump to wherever the new booking landed, so it's visible straight away.
        setStatusFilter('');
        if (view === 'year') setView('month');
        openDay(payload.date);
      } else {
        await api.updateBooking(editingBookingId, payload);
      }
      setEditingBookingId(null);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'slot_taken') {
        setError('slotTakenError');
      } else if (!onAuthError(err)) {
        setError('genericError');
      }
    } finally {
      setSavingBooking(false);
    }
  }

  function goToMonth(y, m) {
    setCursor(monthStart(y, m));
    setConfirming(false);
    // The list under the year grid belongs to the open month, and the cursor
    // follows it, so switching to month view lands on the month just picked.
    setSelectedMonth(m);
    // The day list under the grid belongs to the month on screen, so moving
    // month moves the open day with it — to today when today is in that month,
    // otherwise to the 1st.
    const today = todayStr();
    setSelectedDate(today.slice(0, 7) === `${y}-${pad(m)}` ? today : `${y}-${pad(m)}-01`);
  }

  function stepCursor(delta) {
    if (view === 'week') {
      openDay(addDays(selectedDate, delta * 7));
      return;
    }
    if (view === 'year') {
      // A new year opens on today's month when today is in it, else January.
      const y = year + delta;
      const today = todayStr();
      goToMonth(y, today.slice(0, 4) === String(y) ? Number(today.slice(5, 7)) : 1);
      return;
    }
    const next = month + delta;
    if (next < 1) goToMonth(year - 1, 12);
    else if (next > 12) goToMonth(year + 1, 1);
    else goToMonth(year, next);
  }

  const periodLabel =
    view === 'year'
      ? String(year)
      : view === 'week'
        ? `${formatDate(parseDay(weekDates[0]), lang)} – ${formatDate(parseDay(weekDates[6]), lang)}`
        : `${MONTH_FULL[lang][month - 1]} ${year}`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ fontSize: 22, fontWeight: 500 }}>{T.bookingsTitle}</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {!cleanupView && (
            <>
              <div role="group" aria-label={T.viewLabel} style={{ display: 'flex', gap: 4 }}>
                {[['week', T.viewWeek], ['month', T.viewMonth], ['year', T.viewYear]].map(([key, label]) => (
                  <button
                    key={key}
                    className={view === key ? 'btn-primary' : 'btn-outline'}
                    onClick={() => setView(key)}
                    aria-pressed={view === key}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button className="btn-outline" onClick={() => stepCursor(-1)} aria-label={T.prevWeek}>
                ←
              </button>
              <span style={{ minWidth: 140, textAlign: 'center', fontSize: 14, fontWeight: 600 }}>{periodLabel}</span>
              <button className="btn-outline" onClick={() => stepCursor(1)} aria-label={T.nextWeek}>
                →
              </button>
            </>
          )}
          <select
            className="field-input"
            style={{ width: 160 }}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="">{T.filterAll}</option>
            {Object.entries(STATUS_KEY).map(([value, key]) => (
              <option key={value} value={value}>
                {T[key]}
              </option>
            ))}
          </select>
          <button className="btn-primary" onClick={() => openAddBooking()} disabled={editingBookingId !== null || services.length === 0}>
            {T.addBookingBtn}
          </button>
        </div>
      </div>

      {error && <p style={{ margin: 0, fontSize: 13, color: 'var(--terracotta)' }}>{T[error]}</p>}

      {editingBookingId === 'new' && (
        <BookingForm
          T={T}
          lang={lang}
          title={T.newBookingTitle}
          form={bookingForm}
          setForm={setBookingForm}
          services={services}
          categories={categories}
          saving={savingBooking}
          onSave={saveBooking}
          onCancel={() => {
            setEditingBookingId(null);
            setError(null);
          }}
        />
      )}

      {cleanupView && <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>{T.cancelledViewNote}</p>}

      {/* The week view stays up while the next week loads, rather than
          flashing away and back. */}
      {loading && view !== 'week' ? (
        <p style={{ color: 'var(--muted)' }}>{T.loading}</p>
      ) : (
        <>
          {!cleanupView &&
            (view === 'week' ? (
              <DayTimeline
                T={T}
                lang={lang}
                columns={weekColumns}
                bookings={bookings.filter((b) => weekDates.includes(dateKeyOf(b)))}
                colorBy="status"
                onPickBooking={openEditBooking}
                onPickSlot={
                  editingBookingId === null && services.length > 0
                    ? (_master, time, date) => openAddBooking({ time, date })
                    : null
                }
                // A day's header opens that day's list below.
                onPickDate={openDay}
                onMoveBooking={editingBookingId === null ? moveBooking : null}
                canTake={() => true}
                hint={T.timelineDragHint}
              />
            ) : view === 'year' ? (
              <YearGrid
                T={T}
                lang={lang}
                bookings={bookings}
                selectedMonth={selectedMonth}
                onPickMonth={(m) => goToMonth(year, m)}
              />
            ) : (
              <MonthGrid
                T={T}
                lang={lang}
                year={year}
                month={month}
                byDate={byDate}
                selectedDate={selectedDate}
                onPickDay={(dateStr) => {
                  setConfirming(false);
                  setSelectedDate(dateStr);
                }}
              />
            ))}

          {cancelledListed.length > 0 && (
            <div
              className="card"
              style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '10px 14px' }}
            >
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input type="checkbox" checked={allCancelledSelected} onChange={toggleAllCancelled} />
                {T.selectAllCancelled}
              </label>
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{T.onlyCancelledDeletable}</span>
              {confirming ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginLeft: 'auto', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, color: 'var(--terracotta)' }}>{T.confirmDeleteBookings}</span>
                  <button className="btn-danger-outline" onClick={deleteSelected} disabled={deleting}>
                    {T.confirmDeleteBtn} ({selected.size})
                  </button>
                  <button className="btn-outline" onClick={() => setConfirming(false)} disabled={deleting}>
                    {T.cancelBtn}
                  </button>
                </div>
              ) : (
                <button
                  className="btn-danger-outline"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => setConfirming(true)}
                  disabled={selected.size === 0}
                >
                  {T.deleteSelectedBtn} ({selected.size})
                </button>
              )}
            </div>
          )}

          {!cleanupView && (
            <h3 style={{ fontSize: 14, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              {view === 'year' ? `${MONTH_FULL[lang][selectedMonth - 1]} ${year}` : formatDate(parseDay(selectedDate), lang)}
            </h3>
          )}

          {listed.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontSize: 13.5 }}>
              {loading ? T.loading : cleanupView ? T.noBookingsThisPeriod : view === 'year' ? T.noBookingsThisMonth : T.noBookingsThisDay}
            </p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {listed.map((b) => (
                <div key={b.id} id={`booking-${b.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <BookingRow
                    T={T}
                    lang={lang}
                    booking={b}
                    showDate={cleanupView || view === 'year'}
                    selected={selected.has(b.id)}
                    isEditing={editingBookingId === b.id}
                    onToggle={() => toggleOne(b.id)}
                    onEdit={() => openEditBooking(b)}
                    onChangeStatus={(status) => changeStatus(b.id, status)}
                  />
                  {editingBookingId === b.id && (
                    <BookingForm
                      T={T}
                      lang={lang}
                      title={T.editBookingTitle}
                      form={bookingForm}
                      setForm={setBookingForm}
                      services={services}
                      categories={categories}
                      saving={savingBooking}
                      onSave={saveBooking}
                      onCancel={() => {
                        setEditingBookingId(null);
                        setError(null);
                      }}
                      nested
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function parseDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// The month at a glance: every day of the month with how much is booked on it,
// and the open day highlighted. Picking a day fills the list underneath.
function MonthGrid({ T, lang, year, month, byDate, selectedDate, onPickDay }) {
  const total = daysInMonth(year, month);
  const firstWeekday = (new Date(year, month - 1, 1).getDay() + 6) % 7; // Monday-first
  const cells = [...Array(firstWeekday).fill(null), ...Array.from({ length: total }, (_, i) => i + 1)];
  const today = todayStr();

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 6 }}>
        {MONDAY_FIRST.map((dow) => (
          <span
            key={dow}
            style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textAlign: 'center', textTransform: 'uppercase' }}
          >
            {WEEKDAY_SHORT[lang][dow]}
          </span>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 6 }}>
        {cells.map((day, i) => {
          if (day === null) return <span key={`pad-${i}`} />;
          const dateStr = `${year}-${pad(month)}-${pad(day)}`;
          // Cancelled bookings aren't counted. Finished ones get their own green
          // circle; the rest (confirmed, no-show) keep the terracotta one.
          const dayBookings = (byDate.get(dateStr) || []).filter((b) => b.status !== 'cancelled');
          const done = dayBookings.filter((b) => b.status === 'completed').length;
          const open = dayBookings.length - done;
          const count = dayBookings.length;
          const isSelected = dateStr === selectedDate;
          const isToday = dateStr === today;
          return (
            <button
              key={dateStr}
              onClick={() => onPickDay(dateStr)}
              aria-label={`${day}, ${count} ${pluralize(count, lang, 'bookings')}`}
              aria-pressed={isSelected}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 3,
                minHeight: 54,
                padding: 4,
                borderRadius: 10,
                cursor: 'pointer',
                border: isToday ? '1.5px solid var(--sage)' : '1px solid var(--line)',
                background: isSelected ? 'var(--sage-light)' : 'var(--white)',
              }}
            >
              <span style={{ fontSize: 13.5, fontWeight: isSelected || isToday ? 700 : 500 }}>{day}</span>
              {count > 0 && (
                <span style={{ display: 'flex', gap: 3 }}>
                  {open > 0 && <CountBadge n={open} color="var(--terracotta)" />}
                  {done > 0 && <CountBadge n={done} color="var(--status-done)" />}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CountBadge({ n, color }) {
  return (
    <span
      style={{
        fontSize: 11,
        fontWeight: 700,
        color: 'var(--white)',
        background: color,
        borderRadius: 999,
        padding: '1px 6px',
        lineHeight: 1.5,
      }}
    >
      {n}
    </span>
  );
}

// The year at a glance: one card per month with what it earned, the open month
// highlighted. Picking a month fills the list underneath, the way picking a day
// does in month view. Income counts completed bookings only — the same rule the
// dashboard's figures use, so the two never disagree.
function YearGrid({ T, lang, bookings, selectedMonth, onPickMonth }) {
  const stats = Array.from({ length: 12 }, () => ({ count: 0, completed: 0, income: 0 }));
  for (const b of bookings) {
    const { dateObj } = splitYerevanDateTime(b.start_time);
    const s = stats[dateObj.getMonth()];
    s.count += 1;
    if (b.status === 'completed') {
      s.completed += 1;
      s.income += b.price_at_booking;
    }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 }}>
      {stats.map((s, i) => {
        const isSelected = i + 1 === selectedMonth;
        return (
          <button
            key={i}
            className="card"
            onClick={() => onPickMonth(i + 1)}
            aria-pressed={isSelected}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              textAlign: 'left',
              cursor: 'pointer',
              border: isSelected ? '1.5px solid var(--sage)' : '1px solid var(--line)',
              background: isSelected ? 'var(--sage-light)' : 'var(--white)',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <span style={{ fontFamily: "'Newsreader',serif", fontSize: 16 }}>{MONTH_FULL[lang][i]}</span>
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                {s.count} {pluralize(s.count, lang, 'bookings')} · {T.completedCountLabel} {s.completed}
              </span>
            </div>
            <span style={{ fontSize: 13.5, fontWeight: 700, color: s.income > 0 ? 'var(--sage)' : 'var(--muted)' }}>
              {formatPrice(s.income, lang)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function BookingRow({ T, lang, booking, showDate, selected, isEditing, onToggle, onEdit, onChangeStatus }) {
  const { dateObj, time } = splitYerevanDateTime(booking.start_time);
  // Cancelling is the one status that reaches the guest (a Telegram message if
  // they turned reminders on), and a message can't be unsent — so it alone asks
  // first. Completed / no-show stay one pick, since they're only bookkeeping.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  return (
    <div
      className="card"
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        {/* Only cancelled bookings can be deleted, so only they get a checkbox. */}
        {booking.status === 'cancelled' && (
          <input type="checkbox" checked={selected} onChange={onToggle} aria-label={T.selectBooking} />
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontFamily: "'Newsreader',serif", fontSize: 15 }}>
            {showDate ? `${formatDate(dateObj, lang)} · ` : ''}
            {time} · {(booking.items ?? []).map((z) => z[`name_${lang}`]).join(' · ')}
          </span>
          <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            {booking.customer_name} · {booking.customer_phone} · {formatPrice(booking.price_at_booking, lang)}
          </span>
          <AllergyNote T={T} booking={booking} />
        </div>
      </div>
      {confirmingCancel ? (
        <ConfirmInline
          T={T}
          message={T.confirmCancelBooking}
          confirmLabel={T.confirmCancelBookingBtn}
          cancelLabel={T.keepBookingBtn}
          onConfirm={() => {
            setConfirmingCancel(false);
            onChangeStatus('cancelled');
          }}
          onCancel={() => setConfirmingCancel(false)}
        />
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: STATUS_COLOR[booking.status] }}>
            {T[STATUS_KEY[booking.status]]}
          </span>
          <button className="btn-outline" onClick={onEdit} disabled={isEditing}>
            {T.editBtn}
          </button>
          <select
            className="field-input"
            style={{ width: 150 }}
            value=""
            onChange={(e) => {
              const status = e.target.value;
              if (status === 'cancelled') setConfirmingCancel(true);
              else if (status) onChangeStatus(status);
            }}
          >
            <option value="">{T.markAs}</option>
            {Object.entries(STATUS_KEY)
              .filter(([value]) => value !== booking.status)
              .map(([value, key]) => (
                <option key={value} value={value}>
                  {T[key]}
                </option>
              ))}
          </select>
        </div>
      )}
    </div>
  );
}

// One form for both jobs: adding a booking by hand and editing one that exists.
// Zones are chips with an "add" picker rather than a list of checkboxes — the
// price list runs to two dozen rows, which would bury the rest of the form.
function BookingForm({ T, lang, title, form, setForm, services, categories, saving, onSave, onCancel, nested }) {
  const byId = new Map(services.map((s) => [String(s.id), s]));
  const chosenIds = form.items.map((i) => i.serviceId);

  const addService = (serviceId) => {
    if (!serviceId || chosenIds.includes(serviceId)) return;
    setForm({
      ...form,
      items: [...form.items, { serviceId, durationMinutes: String(MIN_BOOKING_MINUTES) }],
    });
  };
  const removeService = (serviceId) =>
    setForm({ ...form, items: form.items.filter((i) => i.serviceId !== serviceId) });
  const setItemMinutes = (serviceId, minutes) =>
    setForm({
      ...form,
      items: form.items.map((i) => (i.serviceId === serviceId ? { ...i, durationMinutes: minutes } : i)),
    });

  // A client picked from the suggestions brings their phone and name, and
  // their allergies unless some are already written in.
  const pickClient = (client) =>
    setForm({
      ...form,
      customerName: client.name,
      customerPhone: client.phone,
      allergies: form.allergies.trim() ? form.allergies : client.allergies ?? '',
      knownAllergies: client.allergies ?? '',
    });

  const totals = form.items.reduce(
    (acc, item) => {
      const service = byId.get(item.serviceId);
      if (!service) return acc;
      const minutes = service.is_hourly ? Number(item.durationMinutes) || MIN_BOOKING_MINUTES : service.duration_minutes;
      const price = service.is_hourly
        ? Math.round((service.price_amd * minutes) / 60)
        : service.price_amd;
      return { minutes: acc.minutes + minutes, price: acc.price + price };
    },
    { minutes: 0, price: 0 }
  );

  return (
    <div
      className="card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        ...(nested
          ? { marginLeft: 16, borderLeft: '3px solid var(--terracotta)', background: 'var(--bg)' }
          : { borderLeft: '3px solid var(--sage)' }),
      }}
    >
      <h3 style={{ fontSize: 16, fontWeight: 600 }}>{title}</h3>
      <p style={{ margin: 0, fontSize: 12.5, color: 'var(--muted)', maxWidth: 680 }}>{T.manualBookingHint}</p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{T.bookingServiceLabel}</span>
        {form.items.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {form.items.map((item) => {
              const service = byId.get(item.serviceId);
              if (!service) return null;
              return (
                <div
                  key={item.serviceId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    flexWrap: 'wrap',
                    padding: '8px 12px',
                    borderRadius: 999,
                    border: '1px solid var(--line)',
                    background: 'var(--white)',
                  }}
                >
                  <span style={{ fontSize: 13.5 }}>{service[`name_${lang}`]}</span>
                  {service.is_hourly ? (
                    <select
                      className="field-input"
                      style={{ width: 170, padding: '4px 8px' }}
                      value={item.durationMinutes}
                      onChange={(e) => setItemMinutes(item.serviceId, e.target.value)}
                    >
                      {DURATION_CHOICES.map((m) => (
                        <option key={m} value={m}>
                          {formatDuration(m, T.hourUnit, T.minUnit)} ·{' '}
                          {formatPrice(Math.round((service.price_amd * m) / 60), lang)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                      {service.duration_minutes} {T.minUnit} · {formatPrice(service.price_amd, lang)}
                    </span>
                  )}
                  <button
                    onClick={() => removeService(item.serviceId)}
                    aria-label={T.removeZone}
                    style={{ marginLeft: 'auto', fontSize: 16, lineHeight: 1, color: 'var(--muted)' }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <select
          className="field-input"
          value=""
          onChange={(e) => addService(e.target.value)}
          aria-label={T.bookingServiceLabel}
        >
          <option value="">{T.addZone}</option>
          {categories.map((c) => {
            // Most-booked zones first (last 90 days, same order guests see);
            // the sort is stable, so ties keep the price-list order.
            const rows = services
              .filter((s) => s.category_id === c.id && !chosenIds.includes(String(s.id)))
              .sort((a, b) => (b.recent_bookings ?? 0) - (a.recent_bookings ?? 0));
            if (rows.length === 0) return null;
            return (
              <optgroup key={c.id} label={c[`name_${lang}`]}>
                {rows.map((s) => (
                  <option key={s.id} value={String(s.id)}>
                    {s[`name_${lang}`]} ·{' '}
                    {s.is_hourly
                      ? `${formatPrice(s.price_amd, lang)} ${T.perHourSuffix}`
                      : `${s.duration_minutes} ${T.minUnit} · ${formatPrice(s.price_amd, lang)}`}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </select>
        {form.items.length > 0 && (
          <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            {formatDuration(totals.minutes, T.hourUnit, T.minUnit)} ·{' '}
            <strong style={{ color: 'var(--terracotta)' }}>{formatPrice(totals.price, lang)}</strong>
          </span>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
        <Field label={T.dateLabel} type="date" value={form.date} onChange={(v) => setForm({ ...form, date: v })} />
        <Field label={T.timeLabel} type="time" value={form.time} onChange={(v) => setForm({ ...form, time: v })} />
        <ClientField
          T={T}
          lang={lang}
          label={T.customerNameLabel}
          value={form.customerName}
          onChange={(v) => setForm({ ...form, customerName: v })}
          onPick={pickClient}
        />
        <ClientField
          T={T}
          lang={lang}
          label={T.customerPhoneLabel}
          type="tel"
          value={form.customerPhone}
          onChange={(v) => setForm({ ...form, customerPhone: v })}
          onPick={pickClient}
        />
        <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{T.bookingStatusLabel}</span>
          <select
            className="field-input"
            value={form.status}
            onChange={(e) => setForm({ ...form, status: e.target.value })}
          >
            {Object.entries(STATUS_KEY).map(([value, key]) => (
              <option key={value} value={value}>
                {T[key]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <AllergiesField T={T} form={form} setForm={setForm} />
      <div style={{ display: 'flex', gap: 10 }}>
        <button className="btn-primary" onClick={onSave} disabled={saving}>
          {T.saveBtn}
        </button>
        <button className="btn-outline" onClick={onCancel} disabled={saving}>
          {T.cancelBtn}
        </button>
      </div>
    </div>
  );
}

function Field({ label, value, onChange, type = 'text' }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{label}</span>
      <input className="field-input" type={type} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

// A client's allergies on a booking in the list: what this booking says, or
// else what an earlier visit recorded (the client may have booked this one
// themselves). Red either way — it's what Mariam must not miss.
function AllergyNote({ T, booking }) {
  const text = booking.allergies || booking.known_allergies;
  if (!text) return null;
  return (
    <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--status-off)' }}>
      ⚠ {booking.allergies ? T.allergiesLabel : T.allergiesEarlierLabel}: {text}
    </span>
  );
}

// The client's name or phone, suggesting earlier clients as it's typed: picking
// one fills in the rest. Suggestions only follow typing, so opening a booking
// to edit doesn't throw a list over the form.
const SUGGEST_AFTER_MS = 250;

function ClientField({ T, lang, label, value, onChange, onPick, type = 'text' }) {
  const [typed, setTyped] = useState(null);
  const [matches, setMatches] = useState([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = `client-suggestions-${label.replace(/\W+/g, '-')}`;

  useEffect(() => {
    const q = typed?.trim() ?? '';
    if (q.length < 2) {
      setMatches([]);
      return undefined;
    }
    let stale = false;
    const timer = setTimeout(() => {
      api
        .searchClients(q)
        .then((rows) => {
          if (stale) return;
          setMatches(rows);
          setActive(-1);
        })
        .catch(() => !stale && setMatches([]));
    }, SUGGEST_AFTER_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [typed]);

  const choose = (client) => {
    onPick(client);
    setTyped(null);
    setMatches([]);
    setOpen(false);
  };
  const shown = open && matches.length > 0;

  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, position: 'relative' }}>
      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{label}</span>
      <input
        className="field-input"
        type={type}
        value={value}
        autoComplete="off"
        role="combobox"
        aria-expanded={shown}
        aria-controls={listId}
        aria-autocomplete="list"
        onChange={(e) => {
          onChange(e.target.value);
          setTyped(e.target.value);
          setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (!shown) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((i) => (i + 1) % matches.length);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => (i <= 0 ? matches.length - 1 : i - 1));
          } else if (e.key === 'Enter' && active >= 0) {
            e.preventDefault();
            choose(matches[active]);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
      />
      {shown && (
        <ul
          id={listId}
          role="listbox"
          aria-label={T.clientSuggestionsLabel}
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            right: 0,
            zIndex: 20,
            marginTop: 4,
            padding: 4,
            listStyle: 'none',
            background: 'var(--white)',
            border: '1px solid var(--line)',
            borderRadius: 10,
            boxShadow: '0 8px 24px oklch(27% 0.02 90 / 0.14)',
            maxHeight: 280,
            overflowY: 'auto',
          }}
        >
          {matches.map((client, i) => (
            <li
              key={client.phone}
              role="option"
              aria-selected={i === active}
              // Before the input's blur closes the list.
              onMouseDown={(e) => {
                e.preventDefault();
                choose(client);
              }}
              onMouseEnter={() => setActive(i)}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                padding: '7px 10px',
                borderRadius: 7,
                cursor: 'pointer',
                background: i === active ? 'var(--sage-light)' : 'transparent',
              }}
            >
              <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--ink)' }}>{client.name}</span>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {client.phone}
                {client.visits > 0 && ` · ${client.visits} ${pluralize(client.visits, lang, 'visits')}`}
              </span>
              {client.allergies && (
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--status-off)' }}>
                  ⚠ {client.allergies}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </label>
  );
}

// What the client is allergic to. When their earlier visits recorded something
// this booking doesn't say, it's offered to fill in with one tap.
function AllergiesField({ T, form, setForm }) {
  const known = form.knownAllergies?.trim() ?? '';
  const current = form.allergies.trim();
  const offer = known && current !== known;
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{T.allergiesLabel}</span>
      <input
        className="field-input"
        value={form.allergies}
        maxLength={500}
        placeholder={T.allergiesPlaceholder}
        onChange={(e) => setForm({ ...form, allergies: e.target.value })}
        style={current ? { borderColor: 'var(--status-off)', color: 'var(--status-off)', fontWeight: 600 } : undefined}
      />
      {offer && (
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5 }}>
          <span style={{ color: 'var(--status-off)', fontWeight: 600 }}>
            ⚠ {T.allergiesEarlierLabel}: {known}
          </span>
          <button
            type="button"
            className="btn-outline"
            style={{ padding: '3px 10px', fontSize: 12 }}
            onClick={() => setForm({ ...form, allergies: known })}
          >
            {T.useAllergiesBtn}
          </button>
        </span>
      )}
      {known && current === known && (
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{T.allergiesFilledHint}</span>
      )}
    </label>
  );
}
