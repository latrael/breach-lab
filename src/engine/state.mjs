const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function assertKey(kind, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${kind} must be a non-empty string, got ${String(value)}`);
  }
}

function assertAmount(n) {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`amount must be a non-negative safe integer, got ${typeof n === 'string' ? JSON.stringify(n) : String(n)}`);
  }
}

function account(s, addr) {
  if (!hasOwn(s.balances, addr)) defineOwn(s.balances, addr, {});
  return s.balances[addr];
}

export function createState() {
  return { balances: {}, storage: {} };
}

export function getBalance(s, addr, token) {
  if (!hasOwn(s.balances, addr)) return 0;
  const tokens = s.balances[addr];
  return hasOwn(tokens, token) ? tokens[token] : 0;
}

export function credit(s, addr, token, n) {
  assertKey('addr', addr);
  assertKey('token', token);
  assertAmount(n);
  const next = getBalance(s, addr, token) + n;
  if (!Number.isSafeInteger(next)) {
    throw new RangeError(`credit overflows safe integer range: ${addr} ${token} + ${n}`);
  }
  defineOwn(account(s, addr), token, next);
  return next;
}

export function debit(s, addr, token, n) {
  assertKey('addr', addr);
  assertKey('token', token);
  assertAmount(n);
  const current = getBalance(s, addr, token);
  if (n > current) {
    throw new RangeError(`insufficient balance: ${addr} has ${current} ${token}, needs ${n}`);
  }
  const next = current - n;
  defineOwn(account(s, addr), token, next);
  return next;
}

export function cloneState(s) {
  return structuredClone(s);
}
