// Breach Lab Museum: shareable permalinks to one step of an exhibit walkthrough.
//
//   import { encodeWalkthroughHash, parseWalkthroughHash } from './page/permalink.mjs';
//   encodeWalkthroughHash({ exhibitId: 'break-x', step: 2 })  // '#exploits/break-x?step=2'
//   parseWalkthroughHash('#exploits/break-x?step=2')          // { exhibitId: 'break-x', step: 2 }
//   parseWalkthroughHash('#overview')                          // null
//
// step is the 0-based transaction cursor of the replay (the view shows it as
// "step + 1 / n"). The exhibit id goes through encodeURIComponent, so a '/',
// '?', '#', '&' or space inside an id can never split the hash, and parsing
// decodes it again: parse(encode(x)) deep-equals x for every valid x.
//
// Encoding is strict and throws a TypeError on bad input, because that is a
// programming error. Parsing reads the address bar, which anyone can edit, so
// it never throws: another tab, a missing or extra parameter, a negative,
// fractional, zero-padded or unsafe step, or a malformed %-escape all give null.
// Plain ES module with no imports: runs in the browser and in Node alike.

const HASH = /^#exploits\/([^/?#]+)\?step=(0|[1-9][0-9]*)$/;

/**
 * The location.hash that opens exhibit exhibitId at transaction step.
 * @param {{ exhibitId: string, step: number }} link
 * @returns {string} '#exploits/<exhibitId>?step=<step>'
 * @throws {TypeError} when exhibitId is not a non-empty string or step is not
 *   a non-negative safe integer
 */
export function encodeWalkthroughHash({ exhibitId, step } = {}) {
  if (typeof exhibitId !== 'string' || exhibitId === '') {
    throw new TypeError('encodeWalkthroughHash: exhibitId must be a non-empty string');
  }
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new TypeError('encodeWalkthroughHash: step must be a non-negative safe integer');
  }
  return `#exploits/${encodeURIComponent(exhibitId)}?step=${step}`;
}

/**
 * Read a walkthrough permalink back out of a hash.
 * @param {string} hash a location.hash such as '#exploits/break-x?step=2'
 * @returns {{ exhibitId: string, step: number } | null} null for any other hash
 */
export function parseWalkthroughHash(hash) {
  const match = typeof hash === 'string' ? HASH.exec(hash) : null;
  if (!match) return null;
  const step = Number(match[2]);
  if (!Number.isSafeInteger(step)) return null;
  try {
    return { exhibitId: decodeURIComponent(match[1]), step };
  } catch {
    return null; // malformed %-escape such as '%E0%A4%A'
  }
}
