// Workmanship Warranty v1: part of a builder's pay is earned by the second, for as long
// as the work holds up.
//
// When a roof leaks a month after the last payment, the owner has nothing left to hold
// back. Building contracts solve this with "retention": a share of the price is paid
// later. This contract runs the whole job, from the agreement to the last day of the
// warranty, with two live contracts:
//
//   salary-stream  holds the warranty money and pays it out by the second. The escrow is
//                  both employer and employee of each stream. So neither side can cancel
//                  it behind the other's back, and every payment passes through these books.
//   amm-swap       lets an owner who saves in GOLDX pay for a job in USDX.
//
// The life of a job:
//   offered  -> the owner has set the money aside; the builder may accept
//   building -> the builder works, then hands over
//   handed   -> the owner accepts, or anyone does it after three quiet days
//   warranty -> the price is paid and the warranty money flows
//   disputed -> a defect was reported: the clock stops and the rest of the money waits.
//               Once the repair is accepted, the warranty goes on where it stopped.
//   closed   -> nothing is left to pay
//
// Nobody can hold the money hostage by staying silent. An offer can be withdrawn, a late
// builder loses the job, an owner who does not answer accepts, and if the inspector does
// not rule in fourteen days, either side can split the rest in half.
//
// Safety:
//   - Payments are credited to an account here and collected by their owner, so one
//     party's account can never block the payment of the other.
//   - Each call to another contract must move exactly the agreed money, or the whole
//     transaction is undone. While it runs, nobody can call back in.
//   - Jobs are kept in plain objects, not arrays. The engine replaces arrays when an
//     inner call fails, and changes made through an old reference would be lost.
//   - Gifts sent to the contract are harmless: no rule needs an exact balance.
//
// Amounts are whole numbers of the smallest unit. Storage is plain JSON:
//   accounts { address: usdx }, jobs { id: job }, nextJob, lastStream, busy
//
// Deterministic, zero-dependency ESM; runs in Node and the browser.

import * as market from '../amm-swap/v3.mjs';
import * as payroll from '../salary-stream/v2.mjs';

export const id = 'workmanship-warranty';
export const version = 'v1';
export const strictOrigin = true;

export const meta = {
  title: 'Workmanship Warranty',
  summary: 'Escrow for building work: the price is paid on acceptance and the warranty money flows by the second, stops when a defect is reported and goes on after the repair.',
  category: 'escrow',
  dependsOn: ['salary-stream', 'amm-swap'],
};

const DAY = 86400;
const REVIEW = 3 * DAY; // the owner's time to answer a handover
const RULING = 14 * DAY; // the inspector's time to rule
const MAX_TIME = 3650 * DAY; // longest building time or warranty

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);
const positive = (n) => Number.isSafeInteger(n) && n > 0;

function need(condition, message) {
  if (!condition) throw new Error(message);
}

// Addresses become storage keys, so inherited names such as 'constructor' are refused.
function needAddress(ctx, value, label) {
  need(typeof value === 'string' && value !== '' && !(value in Object.prototype), `${label} is not a usable address`);
  need(value !== ctx.self, `${label} cannot be the escrow itself`);
}

// Every changing method starts here.
function open(ctx) {
  needAddress(ctx, ctx.sender, 'sender');
  const s = ctx.storage;
  if (!Object.hasOwn(s, 'jobs')) {
    Object.assign(s, { accounts: {}, jobs: {}, nextJob: 1, lastStream: -1, busy: false });
  }
  need(!s.busy, 'the escrow is in the middle of another call');
  return s;
}

function getJob(s, jobId, ...allowed) {
  need(positive(jobId), 'a job number must be a positive whole number');
  const job = own(s.jobs, String(jobId));
  need(job !== undefined, 'no such job');
  need(allowed.includes(job.status), `not possible while the job is ${job.status}`);
  return job;
}

function credit(s, account, usdx) {
  s.accounts[account] = (own(s.accounts, account) ?? 0) + usdx;
}

// Calls another contract and reports what that did to the escrow's own money.
function callOut(ctx, to, method, ...args) {
  const usdx = ctx.balanceOf(ctx.self, 'USDX');
  const goldx = ctx.balanceOf(ctx.self, 'GOLDX');
  ctx.storage.busy = true;
  const result = ctx.call(to, method, ...args);
  ctx.storage.busy = false;
  return { result, usdx: ctx.balanceOf(ctx.self, 'USDX') - usdx, goldx: ctx.balanceOf(ctx.self, 'GOLDX') - goldx };
}

function payBuilder(s, job, usdx) {
  job.toBuilder += usdx;
  credit(s, job.builder, usdx);
}

// Ends a job: the builder gets `share` of the money still held, the owner the rest.
function close(s, job, share) {
  const rest = job.held - share;
  job.held = 0;
  job.secondsLeft = 0;
  job.status = 'closed';
  job.toOwner += rest;
  payBuilder(s, job, share);
  credit(s, job.owner, rest);
}

// Pays what is due for the work and lets the warranty run, or run on after a repair.
function startWarranty(ctx, s, job) {
  const warranty = job.rate * job.secondsLeft;
  payBuilder(s, job, job.held - warranty); // the price the first time, 0 after a repair
  job.held = 0;
  job.locked = warranty;
  job.status = 'warranty';
  job.clock = ctx.now;
  const { result: stream, usdx, goldx } = callOut(ctx, payroll.id, 'createStream', ctx.self, warranty, job.secondsLeft);
  need(usdx === -warranty && goldx === 0, 'the payroll did not take exactly the warranty money');
  need(Number.isSafeInteger(stream) && stream > s.lastStream, 'the payroll gave no new stream');
  s.lastStream = stream;
  job.stream = stream;
}

// Counts the warranty time since the last payment as earned. Returns its pay.
function earn(ctx, job) {
  const seconds = Math.min(ctx.now - job.clock, job.secondsLeft);
  job.clock += seconds;
  job.secondsLeft -= seconds;
  job.locked -= job.rate * seconds;
  return job.rate * seconds;
}

export const contract = {
  deposit(ctx, usdx) {
    const s = open(ctx);
    need(positive(usdx), 'a deposit must be a positive whole amount');
    ctx.pull('USDX', usdx);
    credit(s, ctx.sender, usdx);
    return s.accounts[ctx.sender];
  },

  // Sells the sender's GOLDX on amm-swap. `minimum` is the least USDX they accept for it.
  depositGold(ctx, goldx, minimum) {
    const s = open(ctx);
    need(positive(goldx) && positive(minimum), 'the gold and its lowest price must be positive whole amounts');
    ctx.pull('GOLDX', goldx);
    const sale = callOut(ctx, market.id, 'swap', 'GOLDX', goldx, minimum);
    need(sale.goldx === -goldx && sale.usdx >= minimum, 'the market did not pay the agreed price');
    credit(s, ctx.sender, sale.usdx);
    return sale.usdx;
  },

  collect(ctx, usdx) {
    const s = open(ctx);
    need(positive(usdx) && usdx <= (own(s.accounts, ctx.sender) ?? 0), 'the account does not hold this amount');
    s.accounts[ctx.sender] -= usdx;
    ctx.transfer(ctx.sender, 'USDX', usdx);
    return s.accounts[ctx.sender];
  },

  // Sets aside `price` plus `rate` USDX for each second of warranty.
  offerJob(ctx, builder, inspector, price, buildTime, rate, warrantyTime) {
    const s = open(ctx);
    needAddress(ctx, builder, 'builder');
    needAddress(ctx, inspector, 'inspector');
    need(new Set([ctx.sender, builder, inspector]).size === 3, 'owner, builder and inspector must be three parties');
    need(positive(price) && positive(rate), 'price and rate must be positive whole amounts');
    need([buildTime, warrantyTime].every((t) => positive(t) && t <= MAX_TIME), 'times run from 1 second to 3650 days');
    const total = price + rate * warrantyTime;
    need(positive(total) && total <= (own(s.accounts, ctx.sender) ?? 0), 'the account does not cover price and warranty');
    s.accounts[ctx.sender] -= total;
    const jobId = s.nextJob;
    s.nextJob += 1;
    s.jobs[jobId] = {
      owner: ctx.sender, builder, inspector, price, buildTime, rate, total, status: 'offered', clock: ctx.now,
      secondsLeft: warrantyTime, held: total, locked: 0, stream: null, toBuilder: 0, toOwner: 0,
    };
    return jobId;
  },

  // By accepting, the builder also agrees to the inspector.
  acceptJob(ctx, jobId) {
    const job = getJob(open(ctx), jobId, 'offered');
    need(ctx.sender === job.builder, 'only the builder can accept the job');
    job.status = 'building';
    job.clock = ctx.now + job.buildTime; // when the work is due
    return job.clock;
  },

  handOver(ctx, jobId) {
    const job = getJob(open(ctx), jobId, 'building');
    need(ctx.sender === job.builder, 'only the builder can hand over the work');
    job.status = 'handed';
    job.clock = ctx.now + REVIEW; // when silence counts as acceptance
    return job.clock;
  },

  // Accepts the work, or a repair. Pays the price and starts or resumes the warranty.
  acceptWork(ctx, jobId) {
    const s = open(ctx);
    const job = getJob(s, jobId, 'handed', 'disputed');
    const silent = job.status === 'handed' && ctx.now >= job.clock;
    need(ctx.sender === job.owner || silent, 'only the owner can accept the work now');
    startWarranty(ctx, s, job);
  },

  // Moves the warranty pay earned so far to the builder's account. Anyone may call it.
  payWarranty(ctx, jobId) {
    const s = open(ctx);
    const job = getJob(s, jobId, 'warranty');
    const earned = earn(ctx, job);
    need(earned > 0, 'nothing has been earned since the last payment');
    if (job.secondsLeft === 0) job.status = 'closed';
    const { usdx, goldx } = callOut(ctx, payroll.id, 'withdraw', job.stream);
    need(usdx === earned && goldx === 0, 'the payroll did not pay exactly what was earned');
    payBuilder(s, job, earned);
    return earned;
  },

  // Calls the inspector. Either side can do it after the handover, and the owner until the
  // warranty ends. The builder keeps what was earned; the rest comes back here and waits.
  dispute(ctx, jobId) {
    const s = open(ctx);
    const job = getJob(s, jobId, 'handed', 'warranty');
    need(ctx.sender === job.owner || (ctx.sender === job.builder && job.status === 'handed'), 'this party cannot open a dispute now');
    if (job.status === 'warranty') {
      const locked = job.locked;
      const earned = earn(ctx, job);
      need(job.secondsLeft > 0, 'the warranty is over');
      job.held = job.locked;
      job.locked = 0;
      const { usdx, goldx } = callOut(ctx, payroll.id, 'cancelStream', job.stream);
      need(usdx === locked && goldx === 0, 'the payroll did not return all the warranty money');
      payBuilder(s, job, earned);
    }
    job.status = 'disputed';
    job.clock = ctx.now + RULING; // when the parties may settle without a ruling
    return job.held;
  },

  // Sound work counts as accepted. Otherwise the owner gets the rest, to hire someone else.
  rule(ctx, jobId, sound) {
    const s = open(ctx);
    const job = getJob(s, jobId, 'disputed');
    need(ctx.sender === job.inspector, 'only the inspector can rule');
    need(typeof sound === 'boolean', 'the ruling must be true or false');
    if (sound) startWarranty(ctx, s, job);
    else close(s, job, 0);
  },

  // For when the inspector stays silent. An odd unit goes to the owner.
  splitUnruled(ctx, jobId) {
    const s = open(ctx);
    const job = getJob(s, jobId, 'disputed');
    need(ctx.sender === job.owner || ctx.sender === job.builder, 'only the owner or the builder can split the rest');
    need(ctx.now >= job.clock, 'the inspector still has time to rule');
    close(s, job, Math.floor(job.held / 2));
  },

  // Gives the held money back to the owner. The builder can always step back; the owner
  // can before the builder accepts, or when the work is late.
  callOff(ctx, jobId) {
    const s = open(ctx);
    const job = getJob(s, jobId, 'offered', 'building', 'handed', 'disputed');
    const free = job.status === 'offered' || (job.status === 'building' && ctx.now >= job.clock);
    need(ctx.sender === job.builder || (ctx.sender === job.owner && free), 'this party cannot call the job off now');
    close(s, job, 0);
  },
};

const jobsOf = ({ state, address }) => Object.values(own(own(state.storage, address), 'jobs') ?? {});
const sum = (numbers) => numbers.reduce((total, n) => total + BigInt(n), 0n);

export const invariants = [
  {
    name: 'accounts-and-jobs-backed',
    description: 'The escrow holds at least the USDX in all accounts plus the money set aside for all jobs.',
    check(view) {
      const { state, address } = view;
      const accounts = Object.values(own(own(state.storage, address), 'accounts') ?? {});
      const held = own(own(state.balances, address), 'USDX') ?? 0;
      return accounts.every((n) => n >= 0) && BigInt(held) >= sum(accounts) + sum(jobsOf(view).map((job) => job.held));
    },
  },
  {
    name: 'every-job-adds-up',
    description: 'The money of each job is always fully accounted for: held here, locked in its stream, paid to the builder or returned to the owner.',
    check(view) {
      return jobsOf(view).every((job) => {
        const parts = [job.held, job.locked, job.toBuilder, job.toOwner];
        return parts.every((n) => Number.isSafeInteger(n) && n >= 0) && sum(parts) === BigInt(job.total);
      });
    },
  },
  {
    name: 'no-pay-before-acceptance',
    description: 'Until the work is accepted or disputed, all its money is held and the builder has received nothing.',
    check(view) {
      return jobsOf(view).every((job) => !['offered', 'building', 'handed'].includes(job.status)
        || (job.held === job.total && job.toBuilder === 0));
    },
  },
  {
    name: 'warranty-covers-time-left',
    description: 'During a warranty exactly the pay for the remaining seconds is locked, in a stream no other job uses, and a closed job holds nothing back.',
    check(view) {
      const jobs = jobsOf(view);
      const streams = jobs.filter((job) => job.stream !== null).map((job) => job.stream);
      return new Set(streams).size === streams.length && jobs.every((job) => {
        if (job.status === 'warranty') return job.held === 0 && job.locked === job.rate * job.secondsLeft;
        return job.locked === 0 && (job.status !== 'closed' || job.held === 0);
      });
    },
  },
];

// A new roof with a 30-day warranty: after ten days it leaks, the builder repairs it, and
// the warranty goes on. Deploys the two live contracts if they are missing. Throws if a
// call fails.
export function normalUse(chain, address) {
  const run = (from, to, method, ...args) => {
    const r = chain.execute({ from, to, method, args });
    if (!r.ok) throw new Error(`normalUse ${to}.${method} failed: ${r.error}`);
    return r.result;
  };
  for (const live of [market, payroll]) {
    if (!chain.isContract(live.id)) chain.deploy(live.id, live.contract);
  }
  chain.fund('market-maker', 'USDX', 1000000000);
  chain.fund('market-maker', 'GOLDX', 10000000);
  chain.fund('nadia', 'USDX', 42000000);
  chain.fund('nadia', 'GOLDX', 10000);
  if (run('market-maker', market.id, 'getReserves').GOLDX === 0) {
    run('market-maker', market.id, 'addLiquidity', 1000000000, 10000000);
  }
  const { USDX, GOLDX } = run('nadia', market.id, 'getReserves');

  run('nadia', address, 'deposit', 42000000);
  run('nadia', address, 'depositGold', 10000, Math.max(1, Math.floor((USDX / GOLDX) * 9800)));
  const roof = run('nadia', address, 'offerJob', 'omar-roofing', 'town-inspector', 40000000, 14 * DAY, 1, 30 * DAY);
  run('omar-roofing', address, 'acceptJob', roof);
  chain.advance(9 * DAY);
  run('omar-roofing', address, 'handOver', roof);
  run('nadia', address, 'acceptWork', roof);
  chain.advance(10 * DAY);
  run('nadia', address, 'dispute', roof);
  chain.advance(2 * DAY);
  run('nadia', address, 'acceptWork', roof);
  chain.advance(5 * DAY);
  run('omar-roofing', address, 'payWarranty', roof);
  run('omar-roofing', address, 'collect', 40000000);
}
