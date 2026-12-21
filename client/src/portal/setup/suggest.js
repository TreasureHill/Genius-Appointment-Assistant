// The Suggest buttons of the setup page (§4.2): a two-word phrase for the
// disarm phrase and the duress word, and a strong 4-digit PIN. Pure apart
// from the browser's random numbers (crypto.getRandomValues); nothing here is
// stored, sent or logged. A suggestion is only a starting point: the page
// still runs it through setupRules.validateCodes like anything typed, and the
// server checks it again on save.
//
// The words are plain, family-friendly nouns and adjectives a homeowner can
// say to an operator over the phone without spelling them (a subset of the
// server's wordlist.js).
import { isWeakPin } from '../../lib/setupRules.js';

const WORDS = Object.freeze([
  // colours
  'amber', 'scarlet', 'violet', 'indigo', 'cobalt', 'azure', 'emerald', 'jade', 'silver', 'bronze',
  'copper', 'ivory', 'coral', 'ruby', 'navy', 'purple', 'yellow', 'green', 'golden', 'crimson',
  // animals
  'tiger', 'otter', 'beaver', 'falcon', 'eagle', 'heron', 'swan', 'penguin', 'dolphin', 'whale',
  'turtle', 'panda', 'koala', 'zebra', 'giraffe', 'camel', 'llama', 'bison', 'pony', 'parrot',
  'pelican', 'walrus', 'raccoon', 'chipmunk', 'hedgehog', 'leopard', 'cheetah', 'beagle', 'collie', 'moose',
  // food
  'apple', 'banana', 'cherry', 'mango', 'peach', 'melon', 'lemon', 'walnut', 'almond', 'maple',
  'muffin', 'waffle', 'pancake', 'bagel', 'pretzel', 'noodle', 'pickle', 'ginger', 'cocoa', 'toffee',
  'caramel', 'vanilla', 'biscuit', 'cupcake', 'popcorn', 'carrot', 'pumpkin', 'radish', 'olive', 'pudding',
  // weather and seasons
  'sunny', 'breezy', 'misty', 'frosty', 'thunder', 'rainbow', 'blizzard', 'drizzle', 'cyclone', 'snowflake',
  'icicle', 'sunrise', 'sunset', 'twilight', 'autumn', 'winter', 'summer', 'moonlight', 'starlight', 'dawn',
  // things
  'anchor', 'basket', 'bucket', 'button', 'candle', 'compass', 'hammer', 'kettle', 'ladder', 'lantern',
  'magnet', 'marble', 'pencil', 'pillow', 'puzzle', 'ribbon', 'rocket', 'teapot', 'trumpet', 'violin',
  'guitar', 'piano', 'banjo', 'flute', 'wagon', 'blanket', 'feather', 'mitten', 'sweater', 'umbrella',
  'whistle', 'balloon', 'crayon', 'notebook', 'toaster', 'telescope', 'hammock', 'tractor', 'bicycle', 'scooter',
  // places
  'harbour', 'island', 'meadow', 'valley', 'canyon', 'river', 'ocean', 'forest', 'prairie', 'glacier',
  'volcano', 'mountain', 'garden', 'orchard', 'village', 'castle', 'cottage', 'cabin', 'bridge', 'tower',
  'windmill', 'library', 'museum', 'lighthouse', 'lagoon', 'summit', 'waterfall', 'oasis', 'canal', 'fjord',
]);

/**
 * A uniform random integer in [0, max) from the browser's crypto source
 * (rejection sampling, so no number is more likely than another).
 * @param {number} max at most 2^32
 */
export function randomInt(max) {
  const n = Math.floor(Number(max));
  if (!(n > 0)) return 0;
  const cryptoObj = typeof window !== 'undefined' ? window.crypto : globalThis.crypto;
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  for (let i = 0; i < 64; i += 1) {
    cryptoObj.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
  return buf[0] % n;
}

const capitalise = (w) => w.charAt(0).toUpperCase() + w.slice(1);
// Same comparison as setupRules (case, spaces, apostrophes, hyphens ignored).
const keyOf = (v) =>
  String(v || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[\s'-]/g, '');

/**
 * Two different words, e.g. "Amber Kettle", never one of `avoid` (the other
 * code word, the current value). Words that are part of a purchaser's name
 * are skipped too.
 * @param {{avoid?: string[], names?: string[], rng?: (max: number) => number}} [o]
 * @returns {string}
 */
export function suggestPhrase({ avoid = [], names = [], rng = randomInt } = {}) {
  const banned = new Set(avoid.map(keyOf).filter(Boolean));
  const nameWords = new Set(
    names
      .flatMap((n) => String(n || '').split(/\s+/))
      .map(keyOf)
      .filter(Boolean)
  );
  const pool = WORDS.filter((w) => !nameWords.has(w));
  for (let i = 0; i < 200; i += 1) {
    const a = pool[rng(pool.length)];
    const b = pool[rng(pool.length)];
    if (a === b) continue;
    const phrase = `${capitalise(a)} ${capitalise(b)}`;
    if (!banned.has(keyOf(phrase))) return phrase;
  }
  return 'Amber Kettle';
}

/**
 * A 4-digit PIN that is not weak (codes.isWeakPin), not in `exclude` (the
 * last 4 digits of the household's phones, the street number) and not in
 * `taken` (the other PINs on the page).
 * @param {{exclude?: Iterable<string>, taken?: Iterable<string>, rng?: (max: number) => number}} [o]
 * @returns {string}
 */
export function suggestPin({ exclude = [], taken = [], rng = randomInt } = {}) {
  const no = new Set([...exclude, ...taken].map(String));
  for (let i = 0; i < 10000; i += 1) {
    const pin = String(rng(10000)).padStart(4, '0');
    if (!isWeakPin(pin) && !no.has(pin)) return pin;
  }
  return '';
}

export const SUGGEST_WORDS = WORDS;
