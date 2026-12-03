// Sealed-Bid Auction v3: hardens v2 against the recorded force-feed
// counterexample (exploits/break-sealed-bid-auction-v2-force-feed.mjs).
//
// v2 bug: 'auction-funds-conserved' demanded held + totalPaidOut ===
// totalDeposited, i.e. that every USDX at the auction address arrived through
// commitBid(). A contract cannot refuse a plain token transfer, so any account
// (or a helper that only calls ctx.transfer) could push USDX to the auction
// and make the conservation check false forever, with no way to recover.
//
// v3 fix:
//  - Solvency is a one-sided bound: held >= totalDeposited - totalPaidOut, and
//    totalPaidOut <= totalDeposited. Unsolicited USDX is inert surplus: no
//    method credits it to any bidder or seller, because every payout is still
//    sized from the per-auction ledger (bid deposits), never from the balance.
//  - The exactness the old equality tried to give now lives in a new
//    storage-only invariant, 'ledger-matches-auctions': the global
//    totalDeposited / totalPaidOut equal the sums of every auction's
//    totalDeposits / totalPaidOut, so the books still close exactly and a
//    force-feed cannot touch them.
//  - Invariant checks read storage and balances through Object.hasOwn, so an
//    address such as 'constructor' or '__proto__' never resolves to an
//    inherited Object.prototype value.
//  - Unchanged from v2: ctx.sender === ctx.self is rejected on every mutating
//    entrypoint, every bid ledger is an own data property (FORBIDDEN_KEYS
//    blocks '__proto__' / 'constructor' / 'prototype'), payouts check the
//    contract balance first, the settlement and winner rules, normalUse(), no
//    node:* imports, plain-JSON storage.
//
// Sealed-Bid Auction v2: hardens v1 against the recorded below-reserve
// counterexample (exploits/break-sealed-bid-auction-v1-below-reserve.mjs).
//
// v1 bug: revealBid() records any positive revealed bid above highestBid into
// auction.highestBid/highestBidder even when that bid is below the reserve, and
// settle() then refunds everyone when there is no winner but never clears those
// two fields. A settled below-reserve auction therefore kept
// highestBidder !== null with highestBid < reserve, which is exactly what the
// 'winner-meets-reserve' invariant forbids: the settled record claimed a winner
// the auction never had, and any reader of highestBidder after settlement (an
// index, a counter, a museum view) would report a sale that never happened.
//
// v2 fix:
//  - settle() records whether it had a winner in `wonBy`, pays the seller only
//    then, and always writes the final winner fields explicitly inside the
//    settlement: highestBidder = wonBy, highestBid = wonBy ? bid : 0. A settled
//    below-reserve auction now carries no winner at all.
//  - The winner fields are written only through a single helper (recordWinner)
//    so reveal, settle and any future path cannot disagree about them.
//  - Self-calls stay rejected on every mutating entrypoint and every bid ledger
//    stays an own data property, so inherited keys such as 'constructor' or
//    '__proto__' cannot be read or written as accounts.
//  - Nothing else changes: the same four invariants, the same normalUse(), the
//    same escrow accounting, no node:* imports, plain-JSON storage.
//
// Sealed-Bid Auction v1: a deterministic commit/reveal auction protocol.
//
// A seller lists an item with a reserve price and two windows: a commit
// window and a reveal window, both measured on the chain clock. During the
// commit window each bidder locks a USDX deposit and records only a hash
// commitment of their bid (FNV-1a over "bid:salt"), so no bid is visible
// while others are still committing. During the reveal window each bidder
// reveals their bid and salt; the contract checks the hash, checks the bid
// does not exceed the locked deposit, and tracks the highest revealed bid
// (ties go to the earliest reveal, so settlement is deterministic). After
// the reveal window anyone may settle: if the highest revealed bid meets
// the reserve, the winner pays exactly their bid to the seller and is
// refunded any deposit excess, and every losing bidder is refunded in full;
// if no bid meets the reserve, every deposit is refunded in full and the
// item stays with the seller. Nothing is ever locked: a settled auction
// always pays out exactly what was deposited into it.
//
// Storage is plain JSON only:
//   {
//     auctions: { [id]: { seller, item, reserve, commitEnd, revealEnd,
//                         status, highestBid, highestBidder,
//                         totalDeposits, totalPaidOut,
//                         bids: { [bidder]: { commitment, deposit,
//                                             revealed, bid } } } },
//     nextId: number,
//     totalDeposited: number,
//     totalPaidOut: number
//   }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'sealed-bid-auction';
export const version = 'v3';

export const meta = {
  title: 'Sealed-Bid Auction',
  summary: 'Commit/reveal sealed-bid auction: bidders lock a USDX deposit behind a hash commitment, reveal bid and salt in a later window, and settlement pays the highest bid meeting the reserve to the seller while refunding every other deposit in full.',
  category: 'auction',
  dependsOn: [],
};

// FNV-1a 32-bit hash, pure JS, deterministic across Node and browsers.
// Commitment scheme: commitmentFor(bid, salt) = fnv1a(`${bid}:${salt}`).
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function commitmentFor(bid, salt) {
  if (!Number.isSafeInteger(bid) || bid <= 0) {
    throw new Error('bid must be a positive safe integer');
  }
  if (typeof salt !== 'string' || salt === '') {
    throw new Error('salt must be a non-empty string');
  }
  return fnv1a(`${bid}:${salt}`);
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function requireSafeKey(value, label) {
  if (typeof value !== 'string' || value === '' || FORBIDDEN_KEYS.has(value)) {
    throw new Error(`${label} must be a non-empty string that is not a reserved object key`);
  }
}

function requirePositiveSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function requireNonNegativeSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

function checkedAdd(a, b, label) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} would leave the safe integer range`);
  }
  return sum;
}

function ownGet(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function state(ctx) {
  const s = ctx.storage;
  if (s.auctions === undefined) s.auctions = {};
  if (s.nextId === undefined) s.nextId = 0;
  if (s.totalDeposited === undefined) s.totalDeposited = 0;
  if (s.totalPaidOut === undefined) s.totalPaidOut = 0;
  return s;
}

function getAuction(s, auctionId) {
  if (!Number.isSafeInteger(auctionId) || auctionId < 0) {
    throw new Error('auctionId must be a non-negative safe integer');
  }
  if (!Object.hasOwn(s.auctions, auctionId)) {
    throw new Error('auction does not exist');
  }
  return s.auctions[auctionId];
}

function payOut(ctx, auction, to, amount) {
  if (amount <= 0) return 0;
  if (ctx.balanceOf(ctx.self, 'USDX') < amount) {
    throw new Error('the auction cannot cover this payout');
  }
  ctx.transfer(to, 'USDX', amount);
  auction.totalPaidOut = checkedAdd(auction.totalPaidOut, amount, 'auction totalPaidOut');
  return amount;
}

// Single writer for the winner fields, so settlement cannot leave a stale winner.
function recordWinner(auction, bidder, bid) {
  auction.highestBidder = bidder;
  auction.highestBid = bid;
}

export const contract = {
  createAuction(ctx, item, reserve, commitDuration, revealDuration) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) {
      throw new Error('the auction contract cannot list its own item');
    }
    requireSafeKey(ctx.sender, 'seller');
    if (typeof item !== 'string' || item === '') {
      throw new Error('item must be a non-empty string');
    }
    requireNonNegativeSafeInteger(reserve, 'reserve');
    requirePositiveSafeInteger(commitDuration, 'commitDuration');
    requirePositiveSafeInteger(revealDuration, 'revealDuration');
    const commitEnd = checkedAdd(ctx.now, commitDuration, 'commitEnd');
    const revealEnd = checkedAdd(commitEnd, revealDuration, 'revealEnd');
    const auctionId = s.nextId;
    s.nextId = auctionId + 1;
    s.auctions[auctionId] = {
      seller: ctx.sender,
      item,
      reserve,
      commitEnd,
      revealEnd,
      status: 'open',
      highestBid: 0,
      highestBidder: null,
      totalDeposits: 0,
      totalPaidOut: 0,
      bids: {},
    };
    return auctionId;
  },

  commitBid(ctx, auctionId, commitment, deposit) {
    const s = state(ctx);
    const auction = getAuction(s, auctionId);
    if (auction.status !== 'open') {
      throw new Error('auction is not open');
    }
    if (ctx.now >= auction.commitEnd) {
      throw new Error('commit window has closed');
    }
    if (ctx.sender === ctx.self) {
      throw new Error('the auction contract cannot bid on its own auction');
    }
    requireSafeKey(ctx.sender, 'bidder');
    if (typeof commitment !== 'string' || commitment === '') {
      throw new Error('commitment must be a non-empty string');
    }
    requirePositiveSafeInteger(deposit, 'deposit');
    if (Object.hasOwn(auction.bids, ctx.sender)) {
      throw new Error('bidder has already committed to this auction');
    }
    if (ctx.balanceOf(ctx.sender, 'USDX') < deposit) {
      throw new Error('insufficient USDX balance for deposit');
    }
    ctx.pull('USDX', deposit);
    auction.bids[ctx.sender] = {
      commitment,
      deposit,
      revealed: false,
      bid: 0,
    };
    auction.totalDeposits = checkedAdd(auction.totalDeposits, deposit, 'auction totalDeposits');
    s.totalDeposited = checkedAdd(s.totalDeposited, deposit, 'totalDeposited');
    return deposit;
  },

  revealBid(ctx, auctionId, bid, salt) {
    const s = state(ctx);
    const auction = getAuction(s, auctionId);
    if (auction.status !== 'open') {
      throw new Error('auction is not open');
    }
    if (ctx.now < auction.commitEnd) {
      throw new Error('reveal window has not opened yet');
    }
    if (ctx.now >= auction.revealEnd) {
      throw new Error('reveal window has closed');
    }
    if (ctx.sender === ctx.self) {
      throw new Error('the auction contract cannot reveal a bid');
    }
    requireSafeKey(ctx.sender, 'bidder');
    if (!Object.hasOwn(auction.bids, ctx.sender)) {
      throw new Error('bidder has no commitment for this auction');
    }
    const entry = auction.bids[ctx.sender];
    if (entry.revealed) {
      throw new Error('bid already revealed');
    }
    requirePositiveSafeInteger(bid, 'bid');
    if (typeof salt !== 'string' || salt === '') {
      throw new Error('salt must be a non-empty string');
    }
    if (commitmentFor(bid, salt) !== entry.commitment) {
      throw new Error('revealed bid and salt do not match the commitment');
    }
    if (bid > entry.deposit) {
      throw new Error('revealed bid exceeds the locked deposit');
    }
    entry.revealed = true;
    entry.bid = bid;
    // Strictly greater wins: ties go to the earliest reveal, deterministically.
    if (bid > auction.highestBid) {
      recordWinner(auction, ctx.sender, bid);
    }
    return bid;
  },

  settle(ctx, auctionId) {
    const s = state(ctx);
    const auction = getAuction(s, auctionId);
    if (auction.status !== 'open') {
      throw new Error('auction is already settled');
    }
    if (ctx.now < auction.revealEnd) {
      throw new Error('reveal window has not closed yet');
    }
    const hasWinner = auction.highestBidder !== null && auction.highestBid >= auction.reserve;
    let paid = 0;
    if (hasWinner) {
      paid += payOut(ctx, auction, auction.seller, auction.highestBid);
    }
    for (const bidder of Object.keys(auction.bids)) {
      const entry = auction.bids[bidder];
      const refund = bidder === auction.highestBidder && hasWinner
        ? entry.deposit - entry.bid
        : entry.deposit;
      paid += payOut(ctx, auction, bidder, refund);
    }
    s.totalPaidOut = checkedAdd(s.totalPaidOut, paid, 'totalPaidOut');
    // The settlement, not the last reveal, decides who won: a below-reserve
    // auction is closed with no winner at all (the v1 bug left the top
    // below-reserve bidder named here and broke 'winner-meets-reserve').
    const wonBy = hasWinner ? auction.highestBidder : null;
    const winningBid = hasWinner ? auction.highestBid : 0;
    recordWinner(auction, wonBy, winningBid);
    auction.status = 'settled';
    return { winner: wonBy, winningBid, paidOut: paid };
  },
};

export const invariants = [
  {
    name: 'auction-funds-conserved',
    description: 'The contract is always solvent against its ledger: USDX held covers everything deposited into auctions minus everything paid out, and payouts never exceed deposits. Unsolicited transfers only add inert surplus that no bidder or seller can claim.',
    check({ state, address }) {
      const storage = ownGet(state.storage, address) ?? {};
      const held = ownGet(ownGet(state.balances, address), 'USDX') ?? 0;
      const deposited = ownGet(storage, 'totalDeposited') ?? 0;
      const paidOut = ownGet(storage, 'totalPaidOut') ?? 0;
      return Number.isSafeInteger(held) && paidOut <= deposited && held >= deposited - paidOut;
    },
  },
  {
    name: 'ledger-matches-auctions',
    description: 'The global totalDeposited and totalPaidOut equal the exact sums of every auction ledger, so the books close exactly regardless of any force-fed balance.',
    check({ state, address }) {
      const storage = ownGet(state.storage, address) ?? {};
      const auctions = ownGet(storage, 'auctions') ?? {};
      let dep = 0n;
      let out = 0n;
      for (const key of Object.keys(auctions)) {
        const auction = auctions[key];
        dep += BigInt(auction.totalDeposits ?? 0);
        out += BigInt(auction.totalPaidOut ?? 0);
      }
      return dep === BigInt(ownGet(storage, 'totalDeposited') ?? 0)
        && out === BigInt(ownGet(storage, 'totalPaidOut') ?? 0);
    },
  },
  {
    name: 'revealed-bids-within-deposits',
    description: 'Every revealed bid is backed by its locked deposit: no revealed bid ever exceeds the deposit its bidder locked at commit time.',
    check({ state, address }) {
      const storage = ownGet(state.storage, address) ?? {};
      const auctions = ownGet(storage, "auctions") ?? {};
      for (const auction of Object.values(auctions)) {
        for (const entry of Object.values(auction.bids ?? {})) {
          if (entry.revealed && entry.bid > entry.deposit) return false;
        }
      }
      return true;
    },
  },
  {
    name: 'settled-auctions-fully-paid-out',
    description: 'Every settled auction paid out exactly what was deposited into it, so no funds stay locked after settlement, and any winner paid at least the reserve with the highest revealed bid.',
    check({ state, address }) {
      const storage = ownGet(state.storage, address) ?? {};
      const auctions = ownGet(storage, "auctions") ?? {};
      for (const auction of Object.values(auctions)) {
        if (auction.status !== 'settled') continue;
        if (auction.totalPaidOut !== auction.totalDeposits) return false;
        if (auction.highestBidder !== null) {
          const winnerBid = auction.bids[auction.highestBidder];
          if (!winnerBid || !winnerBid.revealed || winnerBid.bid !== auction.highestBid) return false;
        }
      }
      return true;
    },
  },
  {
    name: 'winner-meets-reserve',
    description: 'A settled auction records a winner only when the highest revealed bid met the reserve; below-reserve auctions settle with no winner and full refunds.',
    check({ state, address }) {
      const storage = ownGet(state.storage, address) ?? {};
      const auctions = ownGet(storage, "auctions") ?? {};
      for (const auction of Object.values(auctions)) {
        if (auction.status !== 'settled') continue;
        const hasWinner = auction.highestBidder !== null;
        if (hasWinner && auction.highestBid < auction.reserve) return false;
        if (!hasWinner && auction.highestBidder !== null && auction.highestBid >= auction.reserve) return false;
      }
      return true;
    },
  },
];

// Runs a legitimate happy path: seller lists an item with reserve 100,
// three bidders commit hidden bids, all reveal, settlement pays the
// highest bidder's 800 to the seller and refunds the losers in full.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 5000);
  chain.fund('bob', 'USDX', 5000);
  chain.fund('carol', 'USDX', 5000);
  const created = chain.execute({ from: 'dave', to: address, method: 'createAuction', args: ['Vintage clock', 100, 100, 100] });
  if (!created.ok) throw new Error(`normalUse createAuction failed: ${created.error}`);
  const auctionId = created.result;
  const commits = [
    ['alice', 500, 'salt-a'],
    ['bob', 800, 'salt-b'],
    ['carol', 300, 'salt-c'],
  ];
  for (const [bidder, bid, salt] of commits) {
    const committed = chain.execute({ from: bidder, to: address, method: 'commitBid', args: [auctionId, commitmentFor(bid, salt), bid] });
    if (!committed.ok) throw new Error(`normalUse commitBid failed for ${bidder}: ${committed.error}`);
  }
  chain.advance(100);
  for (const [bidder, bid, salt] of commits) {
    const revealed = chain.execute({ from: bidder, to: address, method: 'revealBid', args: [auctionId, bid, salt] });
    if (!revealed.ok) throw new Error(`normalUse revealBid failed for ${bidder}: ${revealed.error}`);
  }
  chain.advance(100);
  const settled = chain.execute({ from: 'dave', to: address, method: 'settle', args: [auctionId] });
  if (!settled.ok) throw new Error(`normalUse settle failed: ${settled.error}`);
  if (settled.result.winner !== 'bob' || settled.result.winningBid !== 800) {
    throw new Error(`normalUse unexpected settlement: ${JSON.stringify(settled.result)}`);
  }
}
