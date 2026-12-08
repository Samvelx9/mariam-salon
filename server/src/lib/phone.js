// The same phone is written many ways: Mariam types "77610321", a guest
// "077 610321" or "+374 77 610321", and some carry invisible direction marks
// pasted from a contact card. There is no clients table — a client is a phone
// number — so wherever the admin side gathers one client's bookings it
// compares this key, not the text: international digits only. Armenian
// numbers without the country code (8 digits, or 9 with a leading 0) get 374
// in front; a leading 00 is dropped.
//
// Returns an SQL expression for the given column.
export function phoneKey(column) {
  const d = `regexp_replace(${column}, '[^0-9]', '', 'g')`;
  return `(CASE
    WHEN ${d} LIKE '00%' THEN substr(${d}, 3)
    WHEN length(${d}) = 9 AND ${d} LIKE '0%' THEN '374' || substr(${d}, 2)
    WHEN length(${d}) = 8 THEN '374' || ${d}
    ELSE ${d} END)`;
}
