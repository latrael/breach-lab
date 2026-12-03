// Salary Stream v2: a deterministic payment-streaming protocol.
//
// An employer funds a stream of USDX for one employee. The stream vests
// linearly at a fixed integer rate per second between start and end, and the
// employee withdraws only what has vested so far. Either side may cancel:
// the employee is paid the vested-but-unclaimed remainder first, then the
// employer is refunded the unvested remainder, and the stream is closed.
//
// v2 fixes exploits/break-salary-stream-v1-force-feed.mjs. In v1 the
// conservation invariant demanded held + paidOut === funded exactly, but any
// account can push USDX to the contract with a plain transfer (there is no
// receive hook to refuse it), so an unsolicited donation broke the equality
// without any stream being touched. Stream accounting never relied on the raw
// balance being exact: every payout is bounded by the per-stream ledger. v2
// therefore states the property that actually matters, solvency against the
// ledger (held >= funded - paidOut, i.e. the contract always covers every
// outstanding obligation; surplus USDX is inert and can never be claimed by a
// stream), and adds an exact ledger invariant (totalFunded and totalOut equal
// the per-stream sums) so the bookkeeping itself stays strictly conserved.
//
// v2 also hardens every mutating method against self-calls
// (ctx.sender === ctx.self) and reads storage only through own properties
// (Object.hasOwn), rejecting __proto__/constructor/prototype as account names.
//
// Storage is plain JSON only:
//   {
//     streams: { [id]: { employer, employee, total, rate, start, end,
//                         withdrawn, refunded, status } },
//     nextId: number,
//     totalFunded: number,
//     totalOut: number
//   }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'salary-stream';
export const version = 'v2';

export const meta = {
  title: 'Salary Stream',
  summary: 'Linear payment streaming: an employer funds USDX that vests per second for one employee, who withdraws only the vested amount; cancelling pays out vested remainder and refunds the rest.',
  category: 'payments',
  dependsOn: [],
};

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function state(ctx) {
  const s = ctx.storage;
  if (!Object.hasOwn(s, 'streams')) s.streams = {};
  if (!Object.hasOwn(s, 'nextId')) s.nextId = 0;
  if (!Object.hasOwn(s, 'totalFunded')) s.totalFunded = 0;
  if (!Object.hasOwn(s, 'totalOut')) s.totalOut = 0;
  return s;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) {
    throw new Error('the stream contract cannot call itself');
  }
}

function requireAccount(value, label) {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (RESERVED_KEYS.has(value)) {
    throw new Error(`${label} must not be a reserved key`);
  }
}

function own(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function requirePositiveSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function getStream(s, streamId) {
  if (!Number.isSafeInteger(streamId) || streamId < 0) {
    throw new Error('streamId must be a non-negative safe integer');
  }
  if (!Object.hasOwn(s.streams, streamId)) {
    throw new Error('stream does not exist');
  }
  return s.streams[streamId];
}

// Vested amount at the current clock: linear from start to end, capped at total.
// Exact integer math: rate * elapsed never exceeds total, so it stays safe.
function vestedAt(stream, now) {
  const elapsed = now - stream.start;
  if (elapsed <= 0) return 0;
  if (elapsed >= stream.end - stream.start) return stream.total;
  return stream.rate * elapsed;
}

export const contract = {
  createStream(ctx, employee, total, durationSeconds) {
    notSelf(ctx);
    const s = state(ctx);
    requireAccount(employee, 'employee');
    requireAccount(ctx.sender, 'employer');
    if (employee === ctx.self) {
      throw new Error('the stream contract cannot be its own employee');
    }
    requirePositiveSafeInteger(total, 'total');
    requirePositiveSafeInteger(durationSeconds, 'durationSeconds');
    if (total % durationSeconds !== 0) {
      throw new Error('total must divide evenly by durationSeconds so the per-second rate is an exact integer');
    }
    const rate = total / durationSeconds;
    if (rate < 1) {
      throw new Error('per-second rate must be at least 1');
    }
    const end = ctx.now + durationSeconds;
    if (!Number.isSafeInteger(end)) {
      throw new RangeError('stream end would leave the safe integer range');
    }
    if (ctx.balanceOf(ctx.sender, 'USDX') < total) {
      throw new Error('insufficient USDX balance');
    }
    const nextFunded = s.totalFunded + total;
    if (!Number.isSafeInteger(nextFunded)) {
      throw new RangeError('totalFunded would leave the safe integer range');
    }
    ctx.pull('USDX', total);
    const streamId = s.nextId;
    s.nextId = streamId + 1;
    s.streams[streamId] = {
      employer: ctx.sender,
      employee,
      total,
      rate,
      start: ctx.now,
      end,
      withdrawn: 0,
      refunded: 0,
      status: 'active',
    };
    s.totalFunded = nextFunded;
    return streamId;
  },

  withdraw(ctx, streamId) {
    notSelf(ctx);
    const s = state(ctx);
    const stream = getStream(s, streamId);
    if (stream.status !== 'active') {
      throw new Error('stream is not active');
    }
    if (ctx.sender !== stream.employee) {
      throw new Error('only the stream employee can withdraw');
    }
    const claimable = vestedAt(stream, ctx.now) - stream.withdrawn;
    if (claimable <= 0) {
      throw new Error('nothing vested to withdraw yet');
    }
    if (ctx.balanceOf(ctx.self, 'USDX') < claimable) {
      throw new Error('the stream cannot cover this withdrawal');
    }
    stream.withdrawn = stream.withdrawn + claimable;
    s.totalOut = s.totalOut + claimable;
    ctx.transfer(stream.employee, 'USDX', claimable);
    return claimable;
  },

  cancelStream(ctx, streamId) {
    notSelf(ctx);
    const s = state(ctx);
    const stream = getStream(s, streamId);
    if (stream.status !== 'active') {
      throw new Error('stream is not active');
    }
    if (ctx.sender !== stream.employer && ctx.sender !== stream.employee) {
      throw new Error('only the employer or the employee can cancel the stream');
    }
    const vested = vestedAt(stream, ctx.now);
    const pay = vested - stream.withdrawn;
    const refund = stream.total - vested;
    if (pay > 0) {
      if (ctx.balanceOf(ctx.self, 'USDX') < pay) {
        throw new Error('the stream cannot cover the vested payout');
      }
      ctx.transfer(stream.employee, 'USDX', pay);
      stream.withdrawn = stream.withdrawn + pay;
    }
    if (refund > 0) {
      if (ctx.balanceOf(ctx.self, 'USDX') < refund) {
        throw new Error('the stream cannot cover the refund');
      }
      ctx.transfer(stream.employer, 'USDX', refund);
      stream.refunded = stream.refunded + refund;
    }
    s.totalOut = s.totalOut + pay + refund;
    stream.status = 'cancelled';
    return { paid: pay, refund };
  },
};

export const invariants = [
  {
    name: 'streams-conserve-funds',
    description: 'The contract is always solvent against its ledger: USDX held plus everything paid out (withdrawals and refunds) covers everything ever funded into streams. Unsolicited transfers only add inert surplus that no stream can claim.',
    check({ state, address }) {
      const storage = own(state.storage, address) ?? {};
      const held = own(own(state.balances, address), 'USDX') ?? 0;
      const funded = own(storage, 'totalFunded') ?? 0;
      const out = own(storage, 'totalOut') ?? 0;
      return Number.isSafeInteger(held) && out <= funded && held >= funded - out;
    },
  },
  {
    name: 'ledger-matches-streams',
    description: 'totalFunded equals the sum of every stream total and totalOut equals the sum of every stream\'s withdrawn plus refunded, so bookkeeping is exactly conserved.',
    check({ state, address }) {
      const storage = own(state.storage, address) ?? {};
      const streams = own(storage, 'streams') ?? {};
      let funded = 0;
      let out = 0;
      for (const key of Object.keys(streams)) {
        const stream = streams[key];
        funded += stream.total;
        out += stream.withdrawn + stream.refunded;
      }
      return funded === (own(storage, 'totalFunded') ?? 0) && out === (own(storage, 'totalOut') ?? 0);
    },
  },
  {
    name: 'withdrawn-within-total',
    description: 'For every stream, withdrawn plus refunded never exceeds the funded total.',
    check({ state, address }) {
      const storage = own(state.storage, address) ?? {};
      const streams = own(storage, 'streams') ?? {};
      for (const key of Object.keys(streams)) {
        const stream = streams[key];
        if (stream.withdrawn + stream.refunded > stream.total) return false;
      }
      return true;
    },
  },
  {
    name: 'cancelled-streams-settled',
    description: 'Every cancelled stream is fully settled: withdrawn plus refunded equals its funded total, so nothing stays locked.',
    check({ state, address }) {
      const storage = own(state.storage, address) ?? {};
      const streams = own(storage, 'streams') ?? {};
      for (const key of Object.keys(streams)) {
        const stream = streams[key];
        if (stream.status === 'cancelled' && stream.withdrawn + stream.refunded !== stream.total) return false;
      }
      return true;
    },
  },
];

// Runs a legitimate happy path plus a cancel path. Throws if any call fails;
// leaves both invariants true: stream 0 fully withdrawn, stream 1 cancelled
// and fully settled.
export function normalUse(chain, address) {
  chain.fund('acme', 'USDX', 1200);
  const created = chain.execute({ from: 'acme', to: address, method: 'createStream', args: ['bob', 1000, 100] });
  if (!created.ok) throw new Error(`normalUse createStream failed: ${created.error}`);
  chain.advance(50);
  const first = chain.execute({ from: 'bob', to: address, method: 'withdraw', args: [created.result] });
  if (!first.ok) throw new Error(`normalUse first withdraw failed: ${first.error}`);
  chain.advance(50);
  const second = chain.execute({ from: 'bob', to: address, method: 'withdraw', args: [created.result] });
  if (!second.ok) throw new Error(`normalUse second withdraw failed: ${second.error}`);
  const created2 = chain.execute({ from: 'acme', to: address, method: 'createStream', args: ['bob', 200, 100] });
  if (!created2.ok) throw new Error(`normalUse second createStream failed: ${created2.error}`);
  chain.advance(25);
  const cancelled = chain.execute({ from: 'acme', to: address, method: 'cancelStream', args: [created2.result] });
  if (!cancelled.ok) throw new Error(`normalUse cancelStream failed: ${cancelled.error}`);
}
