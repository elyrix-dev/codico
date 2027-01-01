/**
 * What pdf.js uses of JavaScript that Node 20 lacks: the methods of iterators (`map.values().some(…)`), standard since Node 22.
 * Put at the start of dist/pdf.js by `npm run bundle:pdf`. Each is added only where it is missing, as the standard has it.
 */
const prototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
const helpers = {
  *map(call) { let i = 0; for (const value of this) { yield call(value, i++); } },
  *filter(call) { let i = 0; for (const value of this) { if (call(value, i++)) { yield value; } } },
  *flatMap(call) { let i = 0; for (const value of this) { yield* call(value, i++); } },
  *take(count) { if (count <= 0) { return; } let left = count; for (const value of this) { yield value; if (--left <= 0) { return; } } },
  *drop(count) { let left = count; for (const value of this) { if (left-- > 0) { continue; } yield value; } },
  reduce(call, ...first) {
    let i = 0, has = first.length > 0, total = first[0];
    for (const value of this) { if (has) { total = call(total, value, i); } else { total = value; has = true; } i++; }
    if (!has) { throw new TypeError('Reduce of an empty iterator without an initial value'); }
    return total;
  },
  toArray() { return [...this]; },
  forEach(call) { let i = 0; for (const value of this) { call(value, i++); } },
  some(call) { let i = 0; for (const value of this) { if (call(value, i++)) { return true; } } return false; },
  every(call) { let i = 0; for (const value of this) { if (!call(value, i++)) { return false; } } return true; },
  find(call) { let i = 0; for (const value of this) { if (call(value, i++)) { return value; } } return undefined; },
};
for (const [name, value] of Object.entries(helpers)) {
  if (typeof prototype[name] !== 'function') { Object.defineProperty(prototype, name, { value, writable: true, configurable: true }); }
}

const Found = globalThis.Iterator ?? Object.assign(function Iterator() { /* only its prototype is used */ }, { prototype });
export { Found as Iterator };
