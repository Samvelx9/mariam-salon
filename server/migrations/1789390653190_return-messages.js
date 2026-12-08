export const shorthands = undefined;

// Mariam's own wording of the "come back" Telegram message — see
// server/src/services/returnReminders.js. Shaped
// { visited: { ru, hy, en }, never: { ru, hy, en } }, holding only the texts
// she changed; anything missing is the built-in default.
export const up = (pgm) => {
  pgm.addColumns('salon_profile', {
    return_messages: { type: 'jsonb', notNull: true, default: '{}' },
  });
};

export const down = (pgm) => {
  pgm.dropColumns('salon_profile', ['return_messages']);
};
