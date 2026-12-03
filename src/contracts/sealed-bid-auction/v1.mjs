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
export const version = 'v1';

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
      auction.highestBid = bid;
      auction.highestBidder = ctx.sender;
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
    auction.status = 'settled';
    return {
      winner: hasWinner ? auction.highestBidder : null,
      winningBid: hasWinner ? auction.highestBid : 0,
      paidOut: paid,
    };
  },
};

export const invariants = [
  {
    name: 'auction-funds-conserved',
    description: 'USDX held by the contract plus everything ever paid out (seller payments and refunds) always equals everything ever deposited into auctions.',
    check({ state, address }) {
      const storage = state.storage[address] ?? {};
      const held = state.balances[address]?.USDX ?? 0;
      const deposited = storage.totalDeposited ?? 0;
      const paidOut = storage.totalPaidOut ?? 0;
      return held + paidOut === deposited;
    },
  },
  {
    name: 'revealed-bids-within-deposits',
    description: 'Every revealed bid is backed by its locked deposit: no revealed bid ever exceeds the deposit its bidder locked at commit time.',
    check({ state, address }) {
      const storage = state.storage[address] ?? {};
      const auctions = storage.auctions ?? {};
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
      const storage = state.storage[address] ?? {};
      const auctions = storage.auctions ?? {};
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
      const storage = state.storage[address] ?? {};
      const auctions = storage.auctions ?? {};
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
