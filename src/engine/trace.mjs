// Deterministic balance diff for Breach Lab transaction traces.
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Computes sorted balance deltas between two { address: { token: amount } } maps.
 * Missing entries count as 0. Only changed (address, token) pairs are returned.
 */
export function diffBalances(before = {}, after = {}) {
  const bMap = before && typeof before === 'object' ? before : {};
  const aMap = after && typeof after === 'object' ? after : {};

  const addresses = new Set([...Object.keys(bMap), ...Object.keys(aMap)]);
  const sortedAddresses = [...addresses].sort(cmp);
  const diff = [];

  for (const address of sortedAddresses) {
    const bTokens = bMap[address] && typeof bMap[address] === 'object' ? bMap[address] : {};
    const aTokens = aMap[address] && typeof aMap[address] === 'object' ? aMap[address] : {};
    const tokens = new Set([...Object.keys(bTokens), ...Object.keys(aTokens)]);
    const sortedTokens = [...tokens].sort(cmp);

    for (const token of sortedTokens) {
      const prev = Object.hasOwn(bTokens, token) ? bTokens[token] : 0;
      const next = Object.hasOwn(aTokens, token) ? aTokens[token] : 0;
      if (prev !== next) {
        diff.push({
          address,
          token,
          before: prev,
          after: next,
          delta: next - prev,
        });
      }
    }
  }

  return diff;
}
