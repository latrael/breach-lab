// Invariant checker: runs a list of named predicates over a read-only view and
// reports one result per invariant, in input order. A check passes only when it
// returns exactly true; anything else fails, and a throw is captured as an error.

function messageOf(err) {
  if (err && typeof err.message === 'string' && err.message.length > 0) return err.message;
  return String(err);
}

export function checkInvariants(view, invariants) {
  if (!Array.isArray(invariants)) {
    throw new TypeError('checkInvariants: invariants must be an array');
  }
  const results = [];
  for (const inv of invariants) {
    if (!inv || typeof inv.name !== 'string') {
      throw new TypeError('checkInvariants: each invariant needs a name');
    }
    if (typeof inv.check !== 'function') {
      throw new TypeError(`checkInvariants: invariant ${inv.name} needs a check function`);
    }
    try {
      const ok = inv.check(view) === true;
      results.push(ok ? { name: inv.name, ok: true } : { name: inv.name, ok: false });
    } catch (err) {
      results.push({ name: inv.name, ok: false, error: messageOf(err) });
    }
  }
  return results;
}
