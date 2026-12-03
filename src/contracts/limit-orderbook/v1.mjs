// Limit Orderbook v1: deterministic central limit order book (CLOB) for
// GOLDX/USDX with price-time priority matching, optional TTL expiry, GTC / IOC /
// FOK time-in-force semantics, and exact safe-integer escrow accounting.
//
// Pricing convention:
//   - Base asset: GOLDX (positive safe integer quantity).
//   - Quote asset: USDX (positive safe integer limitPrice = USDX per 1 GOLDX).
//   - Exact notional for any fill is `fillGold * execPrice` USDX with zero
//     rounding loss or unrecoverable dust.
//   - Resting bids lock `remaining * price` USDX; resting asks lock `remaining`
//     GOLDX. Trades execute at the resting maker's price.
//   - Optional protocol fee (`feeBps`, default 20 bps = 0.20%, max 1000 bps =
//     10%) is deducted from the seller's quote proceeds:
//       fee = floor(notional * feeBps / 10000)
//       sellerProceeds = notional - fee
//     so `buyerPaid === sellerProceeds + fee` holds to the single unit.
//
// Safety properties enforced on every state transition:
//   - All arithmetic uses BigInt with explicit safe-integer bounds checks.
//   - All storage maps use own properties (`Object.hasOwn` / `defineOwn`) so
//     arbitrary address keys cannot trigger prototype collisions.
//   - Self-deposits (`ctx.sender === ctx.self`) and self-trades against own
//     resting orders are rejected.
//   - Crossing expired orders are lazily expired and refunded to their owners
//     during matching so the open book stays strictly uncrossed (`maxBid < minAsk`)
//     at every block height.
//   - Zero `node:*` imports; plain-JSON storage only; deterministic in Node and
//     the browser.

export const id = 'limit-orderbook';
export const version = 'v1';

export const meta = Object.freeze({
  title: 'Limit Orderbook',
  summary: 'Central limit order book matching GOLDX/USDX bids and asks in price-time priority with order expiry, IOC/FOK support, and exact integer escrow.',
  category: 'exchange',
  dependsOn: Object.freeze([]),
});

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const DEFAULT_FEE_BPS = 20; // 0.20%
const MAX_FEE_BPS = 1000;   // 10.00%
const BPS_DENOM = 10000n;
const VALID_TIF = new Set(['GTC', 'IOC', 'FOK']);

export const contract = {
  /**
   * Optional one-time configuration before any orders have been placed.
   * Sets the protocol fee collector address and fee rate in basis points (0..1000).
   */
  configure(ctx, feeCollector, feeBps = DEFAULT_FEE_BPS) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    if (s.configured) {
      throw new Error('limit-orderbook is already configured');
    }
    if (s.nextOrderId > 0) {
      throw new Error('cannot configure after orders have been placed');
    }
    requireAddress(feeCollector, 'feeCollector');
    if (feeCollector === ctx.self) {
      throw new Error('feeCollector cannot be the orderbook itself');
    }
    requireNonNegativeSafeInt(feeBps, 'feeBps');
    if (feeBps > MAX_FEE_BPS) {
      throw new RangeError(`feeBps cannot exceed ${MAX_FEE_BPS}`);
    }
    const cleanBps = feeBps === 0 ? 0 : feeBps;
    s.configured = true;
    s.feeCollector = feeCollector;
    s.feeBps = cleanBps;
    ctx.emit('Configured', { feeCollector, feeBps: cleanBps });
    return { feeCollector, feeBps: cleanBps };
  },

  /**
   * Place a limit buy order for `goldAmount` GOLDX at up to `limitPrice` USDX per GOLDX.
   * Matches crossing resting asks in ascending price, then FIFO order-id priority.
   */
  placeBid(ctx, goldAmount, limitPrice, ttlSeconds = null, timeInForce = 'GTC') {
    requireNotSelf(ctx);
    requirePositiveSafeInt(goldAmount, 'goldAmount');
    requirePositiveSafeInt(limitPrice, 'limitPrice');
    const expiresAt = parseTtl(ctx.now, ttlSeconds);
    const tif = parseTimeInForce(timeInForce);
    // Validate worst-case order notional fits in safe integer range upfront.
    toSafe(BigInt(goldAmount) * BigInt(limitPrice), 'order notional');

    const s = ensureState(ctx);
    const feeBps = BigInt(s.feeBps);
    const takerOrderId = s.nextOrderId;
    const nextOrderId = safeAdd(takerOrderId, 1, 'nextOrderId');

    // Collect crossing open asks in price-time priority (lowest price, earliest id).
    const candidates = openOrdersOnSide(s, 'sell')
      .filter((o) => o.price <= limitPrice)
      .sort(compareAskPriority);

    const toExpire = [];
    const fills = [];
    let remaining = goldAmount;
    let totalFilled = 0;
    let totalUsdxSpent = 0n;
    let totalFees = 0n;

    for (const ask of candidates) {
      if (remaining === 0) break;
      if (isExpired(ask, ctx.now)) {
        toExpire.push(ask);
        continue;
      }
      if (ask.owner === ctx.sender) {
        throw new Error('self-trade not allowed: bid crosses own resting ask');
      }
      const fillGold = Math.min(remaining, ask.remaining);
      const execPrice = ask.price;
      const notional = BigInt(fillGold) * BigInt(execPrice);
      const fee = (notional * feeBps) / BPS_DENOM;
      const sellerProceeds = notional - fee;

      toSafe(notional, 'trade notional');
      toSafe(totalUsdxSpent + notional, 'taker USDX spend');
      toSafe(totalFees + fee, 'trade fees');

      fills.push({ ask, fillGold, execPrice, notional, fee, sellerProceeds });
      remaining -= fillGold;
      totalFilled += fillGold;
      totalUsdxSpent += notional;
      totalFees += fee;
    }

    if (tif === 'FOK' && remaining > 0) {
      throw new Error('FOK bid could not be completely filled');
    }

    const resting = tif === 'GTC' ? remaining : 0;
    const cancelled = tif === 'IOC' ? remaining : 0;
    const restingEscrow = BigInt(resting) * BigInt(limitPrice);
    const totalUsdxToPull = toSafe(totalUsdxSpent + restingEscrow, 'total USDX pull');

    // Pre-check all cumulative ledger bounds before mutating state or moving funds.
    const nextGoldTraded = safeAdd(s.totalGoldTraded, totalFilled, 'totalGoldTraded');
    const nextUsdxTraded = toSafe(BigInt(s.totalUsdxTraded) + totalUsdxSpent, 'totalUsdxTraded');
    const nextFeesEarned = toSafe(BigInt(s.totalFeesEarned) + totalFees, 'totalFeesEarned');
    const nextAccruedFees = toSafe(BigInt(s.accruedFees) + totalFees, 'accruedFees');
    const nextTradeId = safeAdd(s.nextTradeId, fills.length, 'nextTradeId');
    const nextLockedUsdx = toSafe(BigInt(s.lockedUsdx) + restingEscrow, 'lockedUsdx');

    // 1. Lazily expire any stale crossing asks and refund their locked GOLDX.
    for (const stale of toExpire) {
      expireOrderInPlace(ctx, s, stale);
    }

    // 2. Pull exact USDX required for immediate fills plus resting bid escrow.
    if (totalUsdxToPull > 0) {
      ctx.pull('USDX', totalUsdxToPull);
    }

    // 3. Apply fills: update maker asks, transfer seller proceeds, record trades.
    let tradeId = s.nextTradeId;
    const tradeIds = [];
    for (const f of fills) {
      const maker = f.ask;
      maker.filled = safeAdd(maker.filled, f.fillGold, 'maker.filled');
      maker.remaining -= f.fillGold;
      if (maker.remaining === 0) {
        maker.status = 'filled';
      }
      s.lockedGoldx = safeSub(s.lockedGoldx, f.fillGold, 'lockedGoldx');

      const proceedsNum = Number(f.sellerProceeds);
      if (proceedsNum > 0) {
        ctx.transfer(maker.owner, 'USDX', proceedsNum);
      }

      const trade = {
        id: tradeId,
        buyOrderId: takerOrderId,
        sellOrderId: maker.id,
        buyer: ctx.sender,
        seller: maker.owner,
        goldAmount: f.fillGold,
        price: f.execPrice,
        usdxAmount: Number(f.notional),
        fee: Number(f.fee),
        block: ctx.block,
        now: ctx.now,
      };
      s.trades.push(trade);
      tradeIds.push(tradeId);
      ctx.emit('OrderFilled', {
        tradeId,
        buyOrderId: takerOrderId,
        sellOrderId: maker.id,
        buyer: ctx.sender,
        seller: maker.owner,
        goldAmount: f.fillGold,
        price: f.execPrice,
        usdxAmount: Number(f.notional),
        fee: Number(f.fee),
      });
      tradeId += 1;
    }

    // 4. Deliver total purchased GOLDX to the buyer.
    if (totalFilled > 0) {
      ctx.transfer(ctx.sender, 'GOLDX', totalFilled);
    }

    // 5. Commit cumulative counters and persist the taker order record.
    s.nextOrderId = nextOrderId;
    s.nextTradeId = nextTradeId;
    s.totalGoldTraded = nextGoldTraded;
    s.totalUsdxTraded = nextUsdxTraded;
    s.totalFeesEarned = nextFeesEarned;
    s.accruedFees = nextAccruedFees;
    s.lockedUsdx = nextLockedUsdx;

    const status = resting > 0 ? 'open' : (cancelled > 0 ? 'cancelled' : 'filled');
    const order = {
      id: takerOrderId,
      owner: ctx.sender,
      side: 'buy',
      price: limitPrice,
      amount: goldAmount,
      filled: totalFilled,
      remaining: resting,
      cancelled,
      timeInForce: tif,
      createdAt: ctx.now,
      expiresAt,
      status,
    };
    defineOwn(s.orders, String(takerOrderId), order);

    ctx.emit('OrderPlaced', {
      orderId: takerOrderId,
      owner: ctx.sender,
      side: 'buy',
      price: limitPrice,
      amount: goldAmount,
      filled: totalFilled,
      remaining: resting,
      cancelled,
      timeInForce: tif,
      expiresAt,
      status,
    });

    return {
      orderId: takerOrderId,
      status,
      filled: totalFilled,
      remaining: resting,
      cancelled,
      usdxSpent: Number(totalUsdxSpent),
      trades: tradeIds,
    };
  },

  /**
   * Place a limit sell order for `goldAmount` GOLDX at at least `limitPrice` USDX per GOLDX.
   * Matches crossing resting bids in descending price, then FIFO order-id priority.
   */
  placeAsk(ctx, goldAmount, limitPrice, ttlSeconds = null, timeInForce = 'GTC') {
    requireNotSelf(ctx);
    requirePositiveSafeInt(goldAmount, 'goldAmount');
    requirePositiveSafeInt(limitPrice, 'limitPrice');
    const expiresAt = parseTtl(ctx.now, ttlSeconds);
    const tif = parseTimeInForce(timeInForce);
    toSafe(BigInt(goldAmount) * BigInt(limitPrice), 'order notional');

    const s = ensureState(ctx);
    const feeBps = BigInt(s.feeBps);
    const takerOrderId = s.nextOrderId;
    const nextOrderId = safeAdd(takerOrderId, 1, 'nextOrderId');

    // Collect crossing open bids in price-time priority (highest price, earliest id).
    const candidates = openOrdersOnSide(s, 'buy')
      .filter((o) => o.price >= limitPrice)
      .sort(compareBidPriority);

    const toExpire = [];
    const fills = [];
    let remaining = goldAmount;
    let totalFilled = 0;
    let totalUsdxNotional = 0n;
    let totalSellerProceeds = 0n;
    let totalFees = 0n;

    for (const bid of candidates) {
      if (remaining === 0) break;
      if (isExpired(bid, ctx.now)) {
        toExpire.push(bid);
        continue;
      }
      if (bid.owner === ctx.sender) {
        throw new Error('self-trade not allowed: ask crosses own resting bid');
      }
      const fillGold = Math.min(remaining, bid.remaining);
      const execPrice = bid.price;
      const notional = BigInt(fillGold) * BigInt(execPrice);
      const fee = (notional * feeBps) / BPS_DENOM;
      const sellerProceeds = notional - fee;

      toSafe(notional, 'trade notional');
      toSafe(totalUsdxNotional + notional, 'trade quote volume');
      toSafe(totalSellerProceeds + sellerProceeds, 'seller USDX proceeds');
      toSafe(totalFees + fee, 'trade fees');

      fills.push({ bid, fillGold, execPrice, notional, fee, sellerProceeds });
      remaining -= fillGold;
      totalFilled += fillGold;
      totalUsdxNotional += notional;
      totalSellerProceeds += sellerProceeds;
      totalFees += fee;
    }

    if (tif === 'FOK' && remaining > 0) {
      throw new Error('FOK ask could not be completely filled');
    }

    const resting = tif === 'GTC' ? remaining : 0;
    const cancelled = tif === 'IOC' ? remaining : 0;
    const totalGoldToPull = safeAdd(totalFilled, resting, 'total GOLDX pull');

    // Pre-check cumulative ledger bounds before mutating state or moving funds.
    const nextGoldTraded = safeAdd(s.totalGoldTraded, totalFilled, 'totalGoldTraded');
    const nextUsdxTraded = toSafe(BigInt(s.totalUsdxTraded) + totalUsdxNotional, 'totalUsdxTraded');
    const nextFeesEarned = toSafe(BigInt(s.totalFeesEarned) + totalFees, 'totalFeesEarned');
    const nextAccruedFees = toSafe(BigInt(s.accruedFees) + totalFees, 'accruedFees');
    const nextTradeId = safeAdd(s.nextTradeId, fills.length, 'nextTradeId');
    const nextLockedGoldx = safeAdd(s.lockedGoldx, resting, 'lockedGoldx');

    // 1. Lazily expire any stale crossing bids and refund their locked USDX.
    for (const stale of toExpire) {
      expireOrderInPlace(ctx, s, stale);
    }

    // 2. Pull exact GOLDX needed for immediate fills plus resting ask escrow.
    if (totalGoldToPull > 0) {
      ctx.pull('GOLDX', totalGoldToPull);
    }

    // 3. Apply fills: update maker bids, deliver GOLDX to buyers, record trades.
    let tradeId = s.nextTradeId;
    const tradeIds = [];
    for (const f of fills) {
      const maker = f.bid;
      maker.filled = safeAdd(maker.filled, f.fillGold, 'maker.filled');
      maker.remaining -= f.fillGold;
      if (maker.remaining === 0) {
        maker.status = 'filled';
      }
      s.lockedUsdx = toSafe(BigInt(s.lockedUsdx) - f.notional, 'lockedUsdx');

      ctx.transfer(maker.owner, 'GOLDX', f.fillGold);

      const trade = {
        id: tradeId,
        buyOrderId: maker.id,
        sellOrderId: takerOrderId,
        buyer: maker.owner,
        seller: ctx.sender,
        goldAmount: f.fillGold,
        price: f.execPrice,
        usdxAmount: Number(f.notional),
        fee: Number(f.fee),
        block: ctx.block,
        now: ctx.now,
      };
      s.trades.push(trade);
      tradeIds.push(tradeId);
      ctx.emit('OrderFilled', {
        tradeId,
        buyOrderId: maker.id,
        sellOrderId: takerOrderId,
        buyer: maker.owner,
        seller: ctx.sender,
        goldAmount: f.fillGold,
        price: f.execPrice,
        usdxAmount: Number(f.notional),
        fee: Number(f.fee),
      });
      tradeId += 1;
    }

    // 4. Pay net USDX proceeds to the seller.
    const proceedsNum = Number(totalSellerProceeds);
    if (proceedsNum > 0) {
      ctx.transfer(ctx.sender, 'USDX', proceedsNum);
    }

    // 5. Commit cumulative counters and persist the taker order record.
    s.nextOrderId = nextOrderId;
    s.nextTradeId = nextTradeId;
    s.totalGoldTraded = nextGoldTraded;
    s.totalUsdxTraded = nextUsdxTraded;
    s.totalFeesEarned = nextFeesEarned;
    s.accruedFees = nextAccruedFees;
    s.lockedGoldx = nextLockedGoldx;

    const status = resting > 0 ? 'open' : (cancelled > 0 ? 'cancelled' : 'filled');
    const order = {
      id: takerOrderId,
      owner: ctx.sender,
      side: 'sell',
      price: limitPrice,
      amount: goldAmount,
      filled: totalFilled,
      remaining: resting,
      cancelled,
      timeInForce: tif,
      createdAt: ctx.now,
      expiresAt,
      status,
    };
    defineOwn(s.orders, String(takerOrderId), order);

    ctx.emit('OrderPlaced', {
      orderId: takerOrderId,
      owner: ctx.sender,
      side: 'sell',
      price: limitPrice,
      amount: goldAmount,
      filled: totalFilled,
      remaining: resting,
      cancelled,
      timeInForce: tif,
      expiresAt,
      status,
    });

    return {
      orderId: takerOrderId,
      status,
      filled: totalFilled,
      remaining: resting,
      cancelled,
      usdxReceived: proceedsNum,
      trades: tradeIds,
    };
  },

  /**
   * Cancel an open order owned by `ctx.sender` and refund all remaining escrow.
   */
  cancelOrder(ctx, orderId) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    const order = getStoredOrder(s, orderId);
    if (order.status !== 'open') {
      throw new Error(`order ${orderId} is not open`);
    }
    if (order.owner !== ctx.sender) {
      throw new Error('only the order owner can cancel this order');
    }
    const { refundedToken, refundedAmount } = closeOrderAndRefund(ctx, s, order, 'cancelled');
    ctx.emit('OrderCancelled', {
      orderId: order.id,
      owner: order.owner,
      side: order.side,
      refundedToken,
      refundedAmount,
    });
    return { orderId: order.id, refundedToken, refundedAmount };
  },

  /**
   * Permissionlessly expire an open order past its `expiresAt` timestamp and
   * return its locked escrow to the order owner.
   */
  reclaimExpired(ctx, orderId) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    const order = getStoredOrder(s, orderId);
    if (order.status !== 'open') {
      throw new Error(`order ${orderId} is not open`);
    }
    if (!isExpired(order, ctx.now)) {
      throw new Error(`order ${orderId} has not expired`);
    }
    const { refundedToken, refundedAmount } = expireOrderInPlace(ctx, s, order);
    return { orderId: order.id, owner: order.owner, refundedToken, refundedAmount };
  },

  /**
   * Withdraw accrued protocol USDX fees to the configured `feeCollector`.
   */
  withdrawFees(ctx, amount) {
    requireNotSelf(ctx);
    requirePositiveSafeInt(amount, 'withdraw amount');
    const s = ensureState(ctx);
    if (!s.feeCollector) {
      throw new Error('feeCollector is not configured');
    }
    if (ctx.sender !== s.feeCollector) {
      throw new Error('only feeCollector can withdraw protocol fees');
    }
    if (amount > s.accruedFees) {
      throw new Error('withdraw amount exceeds accrued fees');
    }
    const nextWithdrawn = safeAdd(s.withdrawnFees, amount, 'withdrawnFees');
    s.accruedFees = safeSub(s.accruedFees, amount, 'accruedFees');
    s.withdrawnFees = nextWithdrawn;
    ctx.transfer(s.feeCollector, 'USDX', amount);
    ctx.emit('FeesWithdrawn', { feeCollector: s.feeCollector, amount });
    return amount;
  },

  /**
   * Read-only snapshot of active (non-expired) bids and asks plus summary stats.
   */
  getBook(ctx) {
    const s = readStateView(ctx.storage);
    const bids = openOrdersOnSide(s, 'buy')
      .filter((o) => !isExpired(o, ctx.now))
      .sort(compareBidPriority)
      .map(summarizeOrder);
    const asks = openOrdersOnSide(s, 'sell')
      .filter((o) => !isExpired(o, ctx.now))
      .sort(compareAskPriority)
      .map(summarizeOrder);
    return {
      bestBid: bids.length > 0 ? bids[0].price : null,
      bestAsk: asks.length > 0 ? asks[0].price : null,
      bids,
      asks,
      lockedUsdx: s.lockedUsdx,
      lockedGoldx: s.lockedGoldx,
      accruedFees: s.accruedFees,
      feeBps: s.feeBps,
      totalGoldTraded: s.totalGoldTraded,
      totalUsdxTraded: s.totalUsdxTraded,
    };
  },

  /**
   * Read-only inspection of a single order by id, including live expiry status.
   */
  getOrder(ctx, orderId) {
    const s = readStateView(ctx.storage);
    const order = getStoredOrder(s, orderId);
    return {
      ...order,
      expired: isExpired(order, ctx.now),
    };
  },
};

export const invariants = [
  {
    name: 'usdx-solvency',
    description: 'USDX held by the orderbook covers all open buy escrows plus unclaimed fees, and lockedUsdx matches open buy escrows exactly.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const orders = own(s, 'orders') ?? {};
      let expectedLocked = 0n;
      for (const order of Object.values(orders)) {
        if (!order || order.status !== 'open' || order.side !== 'buy') continue;
        if (!isNonNegInt(order.remaining) || !isPosInt(order.price)) return false;
        expectedLocked += BigInt(order.remaining) * BigInt(order.price);
      }
      const lockedUsdx = own(s, 'lockedUsdx') ?? 0;
      const accruedFees = own(s, 'accruedFees') ?? 0;
      if (!isNonNegInt(lockedUsdx) || !isNonNegInt(accruedFees)) return false;
      if (BigInt(lockedUsdx) !== expectedLocked) return false;
      const held = balance(state, address, 'USDX');
      return BigInt(held) >= expectedLocked + BigInt(accruedFees);
    },
  },
  {
    name: 'goldx-solvency',
    description: 'GOLDX held by the orderbook covers all open sell orders, and lockedGoldx matches open sell quantities exactly.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const orders = own(s, 'orders') ?? {};
      let expectedLocked = 0n;
      for (const order of Object.values(orders)) {
        if (!order || order.status !== 'open' || order.side !== 'sell') continue;
        if (!isNonNegInt(order.remaining)) return false;
        expectedLocked += BigInt(order.remaining);
      }
      const lockedGoldx = own(s, 'lockedGoldx') ?? 0;
      if (!isNonNegInt(lockedGoldx)) return false;
      if (BigInt(lockedGoldx) !== expectedLocked) return false;
      const held = balance(state, address, 'GOLDX');
      return BigInt(held) >= expectedLocked;
    },
  },
  {
    name: 'book-uncrossed',
    description: 'Every order conserves amount = filled + remaining + cancelled, open orders have positive remaining quantity, and max open bid price is strictly below min open ask price.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const orders = own(s, 'orders') ?? {};
      let maxBid = null;
      let minAsk = null;
      for (const order of Object.values(orders)) {
        if (!order) return false;
        if (!isPosInt(order.amount) || !isPosInt(order.price)) return false;
        if (!isNonNegInt(order.filled) || !isNonNegInt(order.remaining) || !isNonNegInt(order.cancelled)) {
          return false;
        }
        if (BigInt(order.filled) + BigInt(order.remaining) + BigInt(order.cancelled) !== BigInt(order.amount)) {
          return false;
        }
        if (order.status === 'open') {
          if (order.remaining <= 0) return false;
          if (order.side === 'buy') {
            if (maxBid === null || order.price > maxBid) maxBid = order.price;
          } else if (order.side === 'sell') {
            if (minAsk === null || order.price < minAsk) minAsk = order.price;
          } else {
            return false;
          }
        } else if (order.remaining !== 0) {
          return false;
        }
      }
      if (maxBid !== null && minAsk !== null && maxBid >= minAsk) {
        return false;
      }
      return true;
    },
  },
  {
    name: 'volume-and-fees-reconcile',
    description: 'Cumulative buy fills equal sell fills and totalGoldTraded, trade records sum to reported volume and fees, and accrued plus withdrawn fees equal totalFeesEarned.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const orders = own(s, 'orders') ?? {};
      const trades = own(s, 'trades') ?? [];
      if (!Array.isArray(trades)) return false;

      let buyFilled = 0n;
      let sellFilled = 0n;
      for (const order of Object.values(orders)) {
        if (!order || !isNonNegInt(order.filled)) return false;
        if (order.side === 'buy') buyFilled += BigInt(order.filled);
        else if (order.side === 'sell') sellFilled += BigInt(order.filled);
        else return false;
      }

      let tradeGold = 0n;
      let tradeUsdx = 0n;
      let tradeFees = 0n;
      for (const t of trades) {
        if (!t || !isPosInt(t.goldAmount) || !isPosInt(t.price) || !isPosInt(t.usdxAmount) || !isNonNegInt(t.fee)) {
          return false;
        }
        if (BigInt(t.goldAmount) * BigInt(t.price) !== BigInt(t.usdxAmount)) return false;
        if (BigInt(t.fee) > BigInt(t.usdxAmount)) return false;
        tradeGold += BigInt(t.goldAmount);
        tradeUsdx += BigInt(t.usdxAmount);
        tradeFees += BigInt(t.fee);
      }

      const totalGoldTraded = own(s, 'totalGoldTraded') ?? 0;
      const totalUsdxTraded = own(s, 'totalUsdxTraded') ?? 0;
      const totalFeesEarned = own(s, 'totalFeesEarned') ?? 0;
      const accruedFees = own(s, 'accruedFees') ?? 0;
      const withdrawnFees = own(s, 'withdrawnFees') ?? 0;

      if (
        !isNonNegInt(totalGoldTraded) ||
        !isNonNegInt(totalUsdxTraded) ||
        !isNonNegInt(totalFeesEarned) ||
        !isNonNegInt(accruedFees) ||
        !isNonNegInt(withdrawnFees)
      ) {
        return false;
      }

      return (
        buyFilled === sellFilled &&
        buyFilled === BigInt(totalGoldTraded) &&
        tradeGold === BigInt(totalGoldTraded) &&
        tradeUsdx === BigInt(totalUsdxTraded) &&
        tradeFees === BigInt(totalFeesEarned) &&
        BigInt(accruedFees) + BigInt(withdrawnFees) === BigInt(totalFeesEarned)
      );
    },
  },
];

/**
 * Runs a full realistic exchange lifecycle: configure fees -> rest asks ->
 * crossing bid with partial fill & price improvement -> IOC sell -> resting
 * bids -> cancel -> advance clock -> permissionless expiry reclaim -> fee
 * withdrawal -> book inspection. Leaves a live two-sided book with all 4
 * invariants holding.
 */
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 20000);
  chain.fund('alice', 'GOLDX', 500);
  chain.fund('bob', 'USDX', 10000);
  chain.fund('bob', 'GOLDX', 500);
  chain.fund('carol', 'USDX', 15000);
  chain.fund('carol', 'GOLDX', 500);

  // Configure 25 bps (0.25%) protocol fee routed to treasury.
  run(chain, 'admin', address, 'configure', 'treasury', 25);

  // Alice and Bob post resting asks at 50 and 55 USDX per GOLDX.
  run(chain, 'alice', address, 'placeAsk', 100, 50, 300, 'GTC');
  run(chain, 'bob', address, 'placeAsk', 80, 55, null, 'GTC');

  // Carol bids 120 GOLDX at 52: fills Alice's 100 at 50 (price improvement)
  // and rests the remaining 20 GOLDX at 52.
  run(chain, 'carol', address, 'placeBid', 120, 52, null, 'GTC');

  // Bob submits an IOC sell of 50 GOLDX at 52: fills Carol's resting 20 and
  // immediately cancels the unfilled 30 GOLDX.
  run(chain, 'bob', address, 'placeAsk', 50, 52, null, 'IOC');

  // Alice posts a short-lived bid (TTL 120s); Carol posts and cancels a bid.
  const aliceBid = run(chain, 'alice', address, 'placeBid', 30, 48, 120, 'GTC');
  const carolBid = run(chain, 'carol', address, 'placeBid', 25, 49, null, 'GTC');
  run(chain, 'carol', address, 'cancelOrder', carolBid.orderId);

  // Advance clock so Alice's bid expires; Bob permissionlessly reclaims it.
  chain.advance(120);
  run(chain, 'bob', address, 'reclaimExpired', aliceBid.orderId);

  // Alice places a fresh bid at 51, leaving an active two-sided book (51 / 55).
  run(chain, 'alice', address, 'placeBid', 40, 51, null, 'GTC');

  // Treasury withdraws part of the accrued protocol fees and Bob reads the book.
  run(chain, 'treasury', address, 'withdrawFees', 10);
  run(chain, 'bob', address, 'getBook');
}

// ---------------------------------------------------------------------------
// Internal helpers

function ensureState(ctx) {
  const s = ctx.storage;
  if (own(s, 'configured') === undefined) s.configured = false;
  if (own(s, 'feeCollector') === undefined) s.feeCollector = null;
  if (own(s, 'feeBps') === undefined) s.feeBps = DEFAULT_FEE_BPS;
  if (own(s, 'nextOrderId') === undefined) s.nextOrderId = 0;
  if (own(s, 'nextTradeId') === undefined) s.nextTradeId = 0;
  if (own(s, 'orders') === undefined) s.orders = {};
  if (own(s, 'trades') === undefined) s.trades = [];
  if (own(s, 'lockedUsdx') === undefined) s.lockedUsdx = 0;
  if (own(s, 'lockedGoldx') === undefined) s.lockedGoldx = 0;
  if (own(s, 'accruedFees') === undefined) s.accruedFees = 0;
  if (own(s, 'withdrawnFees') === undefined) s.withdrawnFees = 0;
  if (own(s, 'totalFeesEarned') === undefined) s.totalFeesEarned = 0;
  if (own(s, 'totalGoldTraded') === undefined) s.totalGoldTraded = 0;
  if (own(s, 'totalUsdxTraded') === undefined) s.totalUsdxTraded = 0;
  return s;
}

function readStateView(storage) {
  return {
    configured: own(storage, 'configured') ?? false,
    feeCollector: own(storage, 'feeCollector') ?? null,
    feeBps: own(storage, 'feeBps') ?? DEFAULT_FEE_BPS,
    nextOrderId: own(storage, 'nextOrderId') ?? 0,
    nextTradeId: own(storage, 'nextTradeId') ?? 0,
    orders: own(storage, 'orders') ?? {},
    trades: own(storage, 'trades') ?? [],
    lockedUsdx: own(storage, 'lockedUsdx') ?? 0,
    lockedGoldx: own(storage, 'lockedGoldx') ?? 0,
    accruedFees: own(storage, 'accruedFees') ?? 0,
    withdrawnFees: own(storage, 'withdrawnFees') ?? 0,
    totalFeesEarned: own(storage, 'totalFeesEarned') ?? 0,
    totalGoldTraded: own(storage, 'totalGoldTraded') ?? 0,
    totalUsdxTraded: own(storage, 'totalUsdxTraded') ?? 0,
  };
}

function openOrdersOnSide(s, side) {
  const out = [];
  for (const order of Object.values(s.orders)) {
    if (order && order.status === 'open' && order.side === side) {
      out.push(order);
    }
  }
  return out;
}

function compareAskPriority(a, b) {
  if (a.price !== b.price) return a.price < b.price ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareBidPriority(a, b) {
  if (a.price !== b.price) return a.price > b.price ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function summarizeOrder(o) {
  return {
    id: o.id,
    owner: o.owner,
    side: o.side,
    price: o.price,
    amount: o.amount,
    filled: o.filled,
    remaining: o.remaining,
    expiresAt: o.expiresAt,
  };
}

function isExpired(order, now) {
  return order.expiresAt !== null && now >= order.expiresAt;
}

function closeOrderAndRefund(ctx, s, order, nextStatus) {
  const rem = order.remaining;
  let refundedToken;
  let refundedAmount;
  if (order.side === 'buy') {
    const escrow = BigInt(rem) * BigInt(order.price);
    refundedToken = 'USDX';
    refundedAmount = toSafe(escrow, 'USDX refund');
    s.lockedUsdx = toSafe(BigInt(s.lockedUsdx) - escrow, 'lockedUsdx');
  } else {
    refundedToken = 'GOLDX';
    refundedAmount = rem;
    s.lockedGoldx = safeSub(s.lockedGoldx, rem, 'lockedGoldx');
  }
  order.cancelled = safeAdd(order.cancelled, rem, 'order.cancelled');
  order.remaining = 0;
  order.status = nextStatus;
  if (refundedAmount > 0) {
    ctx.transfer(order.owner, refundedToken, refundedAmount);
  }
  return { refundedToken, refundedAmount };
}

function expireOrderInPlace(ctx, s, order) {
  const { refundedToken, refundedAmount } = closeOrderAndRefund(ctx, s, order, 'expired');
  ctx.emit('OrderExpired', {
    orderId: order.id,
    owner: order.owner,
    side: order.side,
    refundedToken,
    refundedAmount,
  });
  return { refundedToken, refundedAmount };
}

function getStoredOrder(s, orderId) {
  requireNonNegativeSafeInt(orderId, 'orderId');
  const key = String(orderId);
  if (!Object.hasOwn(s.orders, key)) {
    throw new Error(`order ${orderId} does not exist`);
  }
  return s.orders[key];
}

function parseTtl(now, ttlSeconds) {
  if (ttlSeconds === null || ttlSeconds === undefined) return null;
  requirePositiveSafeInt(ttlSeconds, 'ttlSeconds');
  return safeAdd(now, ttlSeconds, 'expiresAt');
}

function parseTimeInForce(tif) {
  if (typeof tif !== 'string' || !VALID_TIF.has(tif)) {
    throw new TypeError("timeInForce must be 'GTC', 'IOC', or 'FOK'");
  }
  return tif;
}

function requireNotSelf(ctx) {
  if (ctx.sender === ctx.self) {
    throw new Error('the orderbook cannot call itself');
  }
}

function requireAddress(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function requirePositiveSafeInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
}

function requireNonNegativeSafeInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function isPosInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

function isNonNegInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function safeAdd(a, b, label) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX_SAFE) {
    throw new RangeError(`${label} exceeds safe integer range`);
  }
  return Number(next);
}

function safeSub(a, b, label) {
  const next = BigInt(a) - BigInt(b);
  if (next < 0n || next > MAX_SAFE) {
    throw new RangeError(`${label} underflows or leaves safe integer range`);
  }
  return Number(next);
}

function toSafe(n, label) {
  if (n < 0n || n > MAX_SAFE) {
    throw new RangeError(`${label} exceeds safe integer range`);
  }
  return Number(n);
}

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function run(chain, from, to, method, ...args) {
  const r = chain.execute({ from, to, method, args });
  if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
  return r.result;
}

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);
const balance = (state, addr, token) => own(own(state.balances, addr), token) ?? 0;
