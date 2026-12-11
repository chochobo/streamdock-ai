// Where each shortcut key goes (#51). Items may carry `place[model] = {page, row, col}`
// (all 1-based, row from the top and col from the left as seen on the device).
// Valid places are taken in file order; everything else fills the free cells after
// the last placed one, so cells the user left empty stay empty. Pure: no I/O.

export const MAX_PAGES = 20;

/** Key indices on a page that can never hold a shortcut (summary keys, back/prev/next). */
export function lockedKeys(layout) {
  const content = new Set(layout.pageContent);
  return Array.from({ length: layout.keyCount }, (_, index) => index).filter(index => !content.has(index));
}

const isInt = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

/**
 * items: keys in display order; each has an `id` and optionally `place` (raw object)
 * or `placeInvalid: true`. Returns `order` (global position -> id or null, no trailing
 * nulls) and how many items had a place for this model that could not be used.
 */
export function placeShortcuts(items, layout) {
  const { model, cols, rows, pageContent } = layout;
  const cap = pageContent.length;
  const order = [];
  const auto = [];
  let misplaced = 0;
  for (const item of items) {
    if (item.placeInvalid) { misplaced++; auto.push(item.id); continue; }
    const place = item.place?.[model];
    if (place === undefined) { auto.push(item.id); continue; }
    const ok = place && typeof place === 'object' && !Array.isArray(place)
      && isInt(place.page, 1, MAX_PAGES) && isInt(place.row, 1, rows) && isInt(place.col, 1, cols);
    const slot = ok ? pageContent.indexOf((place.row - 1) * cols + (place.col - 1)) : -1;
    const at = slot < 0 ? -1 : (place.page - 1) * cap + slot;
    if (at < 0 || order[at]) { misplaced++; auto.push(item.id); continue; }
    order[at] = item.id;
  }
  let next = order.length;
  for (const id of auto) order[next++] = id;
  return { order: Array.from(order, id => id ?? null), misplaced };
}
