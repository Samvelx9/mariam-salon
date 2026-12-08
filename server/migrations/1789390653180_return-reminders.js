export const shorthands = undefined;

// Asking a client back once it's been a while since their last visit — see
// server/src/services/returnReminders.js.
//
// - `salon_profile.return_after_days`: how long after a client's last visit
//   they're due to come back. Both the Telegram message and the "Come back"
//   list on the admin use it.
// - `salon_profile.return_telegram_on`: whether the bot sends that message by
//   itself to clients who turned on Telegram reminders.
// - `bookings.return_reminded_at` / `return_reminded_via`: on a client's last
//   completed visit, when they were asked back and how — 'telegram' by the bot,
//   'manual' when Mariam marked them contacted herself. A later visit starts
//   afresh, since the mark lives on the visit, not on the client.
export const up = (pgm) => {
  pgm.addColumns('salon_profile', {
    return_after_days: { type: 'integer', notNull: true, default: 30 },
    return_telegram_on: { type: 'boolean', notNull: true, default: true },
  });
  pgm.addConstraint('salon_profile', 'salon_profile_return_after_range', {
    check: 'return_after_days BETWEEN 7 AND 365',
  });
  pgm.addColumns('bookings', {
    return_reminded_at: { type: 'timestamptz' },
    return_reminded_via: { type: 'text' },
  });
  pgm.addConstraint('bookings', 'bookings_return_reminded_via', {
    check: "return_reminded_via IN ('telegram', 'manual')",
  });
};

export const down = (pgm) => {
  pgm.dropConstraint('bookings', 'bookings_return_reminded_via');
  pgm.dropColumns('bookings', ['return_reminded_at', 'return_reminded_via']);
  pgm.dropConstraint('salon_profile', 'salon_profile_return_after_range');
  pgm.dropColumns('salon_profile', ['return_after_days', 'return_telegram_on']);
};
