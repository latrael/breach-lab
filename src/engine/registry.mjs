// Breach Lab contract registry: maps string addresses to deployed contracts.
//
// A contract is any object (or function) whose methods the chain calls by
// name. The registry stores the exact object it is given, so getContract
// returns the same reference that was deployed. Addresses are permanent:
// redeploying to a used address throws, so old versions are never
// overwritten (deploy a new version under a new address instead).
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

/**
 * Create an empty registry.
 * A Map is used so that addresses such as 'constructor' or '__proto__'
 * cannot collide with Object.prototype members.
 * @returns {{ contracts: Map<string, object> }}
 */
export function createRegistry() {
  return { contracts: new Map() };
}

/**
 * Deploy a contract under an address.
 * @param {{ contracts: Map<string, object> }} reg registry from createRegistry
 * @param {string} address non-empty address string
 * @param {object|Function} contract the contract implementation
 * @returns {object|Function} the deployed contract (same reference)
 * @throws {TypeError} on a bad registry, address or contract
 * @throws {Error} if the address is already used
 */
export function deploy(reg, address, contract) {
  assertRegistry(reg);
  assertAddress(address);
  if (contract === null || (typeof contract !== 'object' && typeof contract !== 'function')) {
    throw new TypeError(`contract deployed at '${address}' must be an object, got ${contract === null ? 'null' : typeof contract}`);
  }
  if (reg.contracts.has(address)) {
    throw new Error(`address '${address}' is already used by a deployed contract`);
  }
  reg.contracts.set(address, contract);
  return contract;
}

/**
 * Look up a deployed contract.
 * @param {{ contracts: Map<string, object> }} reg registry from createRegistry
 * @param {string} address address used at deploy time
 * @returns {object|Function} the same object that was deployed
 * @throws {Error} for an unknown address
 */
export function getContract(reg, address) {
  assertRegistry(reg);
  assertAddress(address);
  if (!reg.contracts.has(address)) {
    throw new Error(`no contract deployed at '${address}'`);
  }
  return reg.contracts.get(address);
}

/**
 * List every deployed address, sorted ascending in plain string (UTF-16 code
 * unit) order. localeCompare is deliberately not used: its order depends on
 * the runtime's locale, which would break determinism.
 * @param {{ contracts: Map<string, object> }} reg registry from createRegistry
 * @returns {string[]} a new array; changing it does not change the registry
 */
export function listContracts(reg) {
  assertRegistry(reg);
  return [...reg.contracts.keys()].sort();
}

// ---------------------------------------------------------------------------
// Internal helpers

function assertRegistry(reg) {
  if (reg === null || typeof reg !== 'object' || !(reg.contracts instanceof Map)) {
    throw new TypeError('expected a registry from createRegistry()');
  }
}

function assertAddress(address) {
  if (typeof address !== 'string' || address.length === 0) {
    throw new TypeError(`address must be a non-empty string, got ${typeof address === 'string' ? '""' : String(address)}`);
  }
}
