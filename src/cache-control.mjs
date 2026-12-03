// A quoted extension argument can contain commas and escaped quotes.
// Only a complete, argument-free directive supplies no-store evidence.
const NO_STORE = /^[ \t]*no-store[ \t]*$/i;

export function hasNoStore(value) {
  if (typeof value !== 'string') return false;
  let start = 0;
  let quoted = false;
  let found = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quoted && char === '\\') {
      index++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === ',') {
      if (NO_STORE.test(value.slice(start, index))) found = true;
      start = index + 1;
    }
  }
  return !quoted && (found || NO_STORE.test(value.slice(start)));
}
