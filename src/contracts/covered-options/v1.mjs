// Covered Options v1: deterministic physically-settled European call and put
// options desk for GOLDX/USDX with full collateralization, secondary-market
// transfer, partial exercise, permissionless expiry settlement, and exact
// safe-integer accounting.
//
// Option lifecycle & collateral rules:
//   - Call option: writer locks `amount` GOLDX collateral upfront. During the
//     exercise window [expiryAt, windowEnd), the holder may exercise `qty`
//     GOLDX by paying `qty * strikePrice` USDX to the writer and receiving
//     `qty` GOLDX from locked collateral.
//   - Put option: writer locks `amount * strikePrice` USDX collateral upfront.
//     During [expiryAt, windowEnd), the holder may exercise `qty` GOLDX by
//     delivering `qty` GOLDX to the writer and receiving `qty * strikePrice`
//     USDX from locked collateral.
//   - Timeline partitions cleanly with no overlap or gap:
//       [createdAt, expiryAt)   offered (cancellable / purchasable) or active
//       [expiryAt, windowEnd)   active options are exercisable; unsold offers
//                               are reclaimable by anyone
//       [windowEnd, +Infinity)  unexercised collateral is reclaimable by anyone
//   - Optional protocol fee (`feeBps`, default 0 bps, max 1000 bps = 10%) is
//     configured once before any option is written and charged on option
//     premiums at purchase time:
//       fee = floor(premium * feeBps / 10000)
//       writerProceeds = premium - fee
//     so `buyerPaid === writerProceeds + fee` holds to the single unit.
//
// Safety properties enforced on every state transition:
//   - All arithmetic uses BigInt with explicit safe-integer bounds checks
//     performed before any state mutation or token movement.
//   - All storage reads/writes use own-property helpers (`Object.hasOwn` /
//     `Object.defineProperty`) so arbitrary keys cannot collide with
//     `Object.prototype` members (`constructor`, `toString`, `__proto__`, etc.).
//   - Self-calls (`ctx.sender === ctx.self`) and self-referential counterparties
//     are rejected on every mutating entrypoint.
//   - Zero external `ctx.call` invocations (no reentrancy surface); Checks-
//     Effects-Interactions ordering throughout.
//   - Zero `node:*` imports; plain-JSON storage only; deterministic in Node
//     and the browser.

export const id = 'covered-options';
export const version = 'v1';

export const meta = Object.freeze({
  title: 'Covered Options',
  summary: 'Physically-settled European call and put options desk for GOLDX/USDX with full collateral escrow, partial exercise, transferability, and permissionless expiry settlement.',
  category: 'derivatives',
  dependsOn: Object.freeze([]),
});

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_FEE_BPS = 1000; // 10.00%
const BPS_DENOM = 10000n;
const VALID_KINDS = new Set(['call', 'put']);

export const contract = {
  /**
   * Optional one-time desk configuration before any options have been written.
   * Sets the protocol fee collector address and premium fee in basis points (0..1000).
   */
  configure(ctx, feeCollector, feeBps) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    if (s.configured) {
      throw new Error('covered-options is already configured');
    }
    if (s.nextOptionId > 0) {
      throw new Error('cannot configure after options have been written');
    }
    requireAddress(feeCollector, 'feeCollector');
    if (feeCollector === ctx.self) {
      throw new Error('feeCollector cannot be the options contract itself');
    }
    requireNonNegativeSafeInt(feeBps, 'feeBps');
    if (feeBps > MAX_FEE_BPS) {
      throw new RangeError(`feeBps cannot exceed ${MAX_FEE_BPS}`);
    }
    const cleanBps = normalizeZero(feeBps);
    s.configured = true;
    s.feeCollector = feeCollector;
    s.feeBps = cleanBps;
    ctx.emit('Configured', { feeCollector, feeBps: cleanBps });
    return { feeCollector, feeBps: cleanBps };
  },

  /**
   * Write and fully collateralize a new European call or put option offer.
   * Calls lock `goldAmount` GOLDX; puts lock `goldAmount * strikePrice` USDX.
   */
  writeOption(ctx, kind, goldAmount, strikePrice, premium, expiryDelay, exerciseWindow) {
    requireNotSelf(ctx);
    const cleanKind = parseKind(kind);
    requirePositiveSafeInt(goldAmount, 'goldAmount');
    requirePositiveSafeInt(strikePrice, 'strikePrice');
    requirePositiveSafeInt(premium, 'premium');
    requirePositiveSafeInt(expiryDelay, 'expiryDelay');
    requirePositiveSafeInt(exerciseWindow, 'exerciseWindow');

    const notionalBig = BigInt(goldAmount) * BigInt(strikePrice);
    const notional = toSafe(notionalBig, 'option strike notional');
    const expiryAt = safeAdd(ctx.now, expiryDelay, 'expiryAt');
    const windowEnd = safeAdd(expiryAt, exerciseWindow, 'windowEnd');

    const s = ensureState(ctx);
    const optionId = s.nextOptionId;
    const nextOptionId = safeAdd(optionId, 1, 'nextOptionId');

    const collateralToken = cleanKind === 'call' ? 'GOLDX' : 'USDX';
    const collateralAmount = cleanKind === 'call' ? goldAmount : notional;
    const nextLockedGoldx = cleanKind === 'call'
      ? safeAdd(s.lockedGoldx, goldAmount, 'lockedGoldx')
      : s.lockedGoldx;
    const nextLockedUsdx = cleanKind === 'put'
      ? toSafe(BigInt(s.lockedUsdx) + notionalBig, 'lockedUsdx')
      : s.lockedUsdx;

    if (ctx.balanceOf(ctx.sender, collateralToken) < collateralAmount) {
      throw new Error(`insufficient ${collateralToken} balance for collateral`);
    }

    ctx.pull(collateralToken, collateralAmount);

    const record = {
      id: optionId,
      kind: cleanKind,
      writer: ctx.sender,
      holder: null,
      amount: goldAmount,
      exercised: 0,
      remaining: goldAmount,
      reclaimed: 0,
      cancelled: 0,
      strikePrice,
      premium,
      createdAt: ctx.now,
      expiryAt,
      windowEnd,
      status: 'offered',
    };

    defineOwn(s.options, String(optionId), record);
    s.nextOptionId = nextOptionId;
    s.lockedGoldx = nextLockedGoldx;
    s.lockedUsdx = nextLockedUsdx;

    ctx.emit('OptionWritten', {
      optionId,
      kind: cleanKind,
      writer: ctx.sender,
      amount: goldAmount,
      strikePrice,
      premium,
      collateralToken,
      collateralAmount,
      expiryAt,
      windowEnd,
    });

    return {
      optionId,
      kind: cleanKind,
      collateralToken,
      collateralAmount,
      expiryAt,
      windowEnd,
    };
  },

  /**
   * Cancel an unsold option offer before expiry and refund 100% of locked
   * collateral to the writer.
   */
  cancelOffer(ctx, optionId) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    const option = getStoredOption(s, optionId);
    if (option.status !== 'offered') {
      throw new Error(`option ${optionId} is not an open offer`);
    }
    if (ctx.sender !== option.writer) {
      throw new Error('only the option writer can cancel an offer');
    }
    if (ctx.now >= option.expiryAt) {
      throw new Error('offer has already expired; use reclaimExpired');
    }

    const { token, amount } = releaseRemainingCollateral(s, option);
    option.cancelled = option.remaining;
    option.remaining = 0;
    option.status = 'cancelled';

    ctx.transfer(option.writer, token, amount);
    ctx.emit('OfferCancelled', {
      optionId: option.id,
      writer: option.writer,
      refundedToken: token,
      refundedAmount: amount,
    });

    return {
      optionId: option.id,
      refundedToken: token,
      refundedAmount: amount,
    };
  },

  /**
   * Purchase an offered option strictly before its expiry by paying the USDX
   * premium. Protocol fee (if configured) accrues to feeCollector and the net
   * premium transfers immediately to the writer.
   */
  buyOption(ctx, optionId) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    const option = getStoredOption(s, optionId);
    if (option.status !== 'offered') {
      throw new Error(`option ${optionId} is not available for purchase`);
    }
    if (ctx.now >= option.expiryAt) {
      throw new Error(`option ${optionId} offer has expired`);
    }
    if (ctx.sender === option.writer) {
      throw new Error('writer cannot buy own option');
    }

    const premiumBig = BigInt(option.premium);
    const feeBig = s.configured ? (premiumBig * BigInt(s.feeBps)) / BPS_DENOM : 0n;
    const writerProceedsBig = premiumBig - feeBig;
    const fee = toSafe(feeBig, 'premium fee');
    const writerProceeds = toSafe(writerProceedsBig, 'writer proceeds');

    const nextAccruedFees = toSafe(BigInt(s.accruedFees) + feeBig, 'accruedFees');
    const nextTotalFeesEarned = toSafe(BigInt(s.totalFeesEarned) + feeBig, 'totalFeesEarned');
    const nextPremiumVolume = toSafe(BigInt(s.totalPremiumVolume) + premiumBig, 'totalPremiumVolume');

    if (ctx.balanceOf(ctx.sender, 'USDX') < option.premium) {
      throw new Error('insufficient USDX balance for option premium');
    }

    ctx.pull('USDX', option.premium);

    option.holder = ctx.sender;
    option.status = 'active';
    s.accruedFees = nextAccruedFees;
    s.totalFeesEarned = nextTotalFeesEarned;
    s.totalPremiumVolume = nextPremiumVolume;

    if (writerProceeds > 0) {
      ctx.transfer(option.writer, 'USDX', writerProceeds);
    }

    ctx.emit('OptionPurchased', {
      optionId: option.id,
      buyer: ctx.sender,
      writer: option.writer,
      premium: option.premium,
      fee,
      writerProceeds,
    });

    return {
      optionId: option.id,
      holder: ctx.sender,
      premium: option.premium,
      fee,
      writerProceeds,
    };
  },

  /**
   * Transfer an active option position to a new holder prior to windowEnd.
   */
  transferOption(ctx, optionId, to) {
    requireNotSelf(ctx);
    requireAddress(to, 'to');
    const s = ensureState(ctx);
    const option = getStoredOption(s, optionId);
    if (option.status !== 'active') {
      throw new Error(`option ${optionId} is not active`);
    }
    if (ctx.sender !== option.holder) {
      throw new Error('only the current option holder can transfer it');
    }
    if (ctx.now >= option.windowEnd) {
      throw new Error(`option ${optionId} exercise window has closed`);
    }
    if (to === ctx.self) {
      throw new Error('cannot transfer option to the options contract itself');
    }
    if (to === option.holder) {
      throw new Error('cannot transfer option to its current holder');
    }
    if (to === option.writer) {
      throw new Error('cannot transfer option to its writer');
    }

    const from = option.holder;
    option.holder = to;

    ctx.emit('OptionTransferred', {
      optionId: option.id,
      from,
      to,
      remaining: option.remaining,
    });

    return {
      optionId: option.id,
      from,
      to,
      remaining: option.remaining,
    };
  },

  /**
   * Physically exercise `qty` GOLDX of an active option during its exercise
   * window [expiryAt, windowEnd). Supports partial or full exercise.
   */
  exercise(ctx, optionId, qty) {
    requireNotSelf(ctx);
    requirePositiveSafeInt(qty, 'qty');
    const s = ensureState(ctx);
    const option = getStoredOption(s, optionId);
    if (option.status !== 'active') {
      throw new Error(`option ${optionId} is not active`);
    }
    if (ctx.sender !== option.holder) {
      throw new Error('only the option holder can exercise');
    }
    if (ctx.now < option.expiryAt) {
      throw new Error(`option ${optionId} is not exercisable before expiryAt`);
    }
    if (ctx.now >= option.windowEnd) {
      throw new Error(`option ${optionId} exercise window has closed`);
    }
    if (qty > option.remaining) {
      throw new Error('exercise qty exceeds remaining option amount');
    }

    const strikeNotionalBig = BigInt(qty) * BigInt(option.strikePrice);
    const strikeNotional = toSafe(strikeNotionalBig, 'exercise strike notional');

    const nextExercised = safeAdd(option.exercised, qty, 'option.exercised');
    const nextRemaining = safeSub(option.remaining, qty, 'option.remaining');
    const nextTotalExerciseGold = safeAdd(s.totalExerciseGold, qty, 'totalExerciseGold');
    const nextTotalExerciseUsdx = toSafe(
      BigInt(s.totalExerciseUsdx) + strikeNotionalBig,
      'totalExerciseUsdx',
    );

    if (option.kind === 'call') {
      if (ctx.balanceOf(ctx.sender, 'USDX') < strikeNotional) {
        throw new Error('insufficient USDX balance to exercise call');
      }
      const nextLockedGoldx = safeSub(s.lockedGoldx, qty, 'lockedGoldx');

      // Effects before external transfers.
      option.exercised = nextExercised;
      option.remaining = nextRemaining;
      if (nextRemaining === 0) option.status = 'exercised';
      s.lockedGoldx = nextLockedGoldx;
      s.totalExerciseGold = nextTotalExerciseGold;
      s.totalExerciseUsdx = nextTotalExerciseUsdx;

      // Interactions: pull strike USDX from holder, pay writer, deliver GOLDX collateral.
      ctx.pull('USDX', strikeNotional);
      ctx.transfer(option.writer, 'USDX', strikeNotional);
      ctx.transfer(option.holder, 'GOLDX', qty);
    } else {
      if (ctx.balanceOf(ctx.sender, 'GOLDX') < qty) {
        throw new Error('insufficient GOLDX balance to exercise put');
      }
      const nextLockedUsdx = toSafe(BigInt(s.lockedUsdx) - strikeNotionalBig, 'lockedUsdx');

      // Effects before external transfers.
      option.exercised = nextExercised;
      option.remaining = nextRemaining;
      if (nextRemaining === 0) option.status = 'exercised';
      s.lockedUsdx = nextLockedUsdx;
      s.totalExerciseGold = nextTotalExerciseGold;
      s.totalExerciseUsdx = nextTotalExerciseUsdx;

      // Interactions: pull GOLDX from holder, deliver to writer, pay USDX collateral.
      ctx.pull('GOLDX', qty);
      ctx.transfer(option.writer, 'GOLDX', qty);
      ctx.transfer(option.holder, 'USDX', strikeNotional);
    }

    ctx.emit('OptionExercised', {
      optionId: option.id,
      kind: option.kind,
      holder: option.holder,
      writer: option.writer,
      qty,
      strikeNotional,
      remaining: option.remaining,
      status: option.status,
    });

    return {
      optionId: option.id,
      kind: option.kind,
      qty,
      strikeNotional,
      remaining: option.remaining,
      status: option.status,
    };
  },

  /**
   * Permissionless expiry cleanup: returns remaining locked collateral to the
   * writer once an unsold offer passes `expiryAt` or an active option passes
   * `windowEnd`.
   */
  reclaimExpired(ctx, optionId) {
    requireNotSelf(ctx);
    const s = ensureState(ctx);
    const option = getStoredOption(s, optionId);

    if (option.status === 'offered') {
      if (ctx.now < option.expiryAt) {
        throw new Error(`offer ${optionId} has not expired yet`);
      }
    } else if (option.status === 'active') {
      if (ctx.now < option.windowEnd) {
        throw new Error(`option ${optionId} exercise window has not closed yet`);
      }
    } else {
      throw new Error(`option ${optionId} is already settled (${option.status})`);
    }

    const { token, amount } = releaseRemainingCollateral(s, option);
    option.reclaimed = option.remaining;
    option.remaining = 0;
    option.status = 'expired';

    ctx.transfer(option.writer, token, amount);
    ctx.emit('OptionExpired', {
      optionId: option.id,
      writer: option.writer,
      reclaimedQty: option.reclaimed,
      refundedToken: token,
      refundedAmount: amount,
    });

    return {
      optionId: option.id,
      writer: option.writer,
      reclaimedQty: option.reclaimed,
      refundedToken: token,
      refundedAmount: amount,
    };
  },

  /**
   * Withdraw accrued protocol premium fees to the configured feeCollector.
   */
  withdrawFees(ctx, amount) {
    requireNotSelf(ctx);
    requirePositiveSafeInt(amount, 'amount');
    const s = ensureState(ctx);
    if (!s.configured || s.feeCollector === null) {
      throw new Error('fee collector is not configured');
    }
    if (ctx.sender !== s.feeCollector) {
      throw new Error('only the feeCollector can withdraw fees');
    }
    if (amount > s.accruedFees) {
      throw new Error('withdraw amount exceeds accrued fees');
    }
    if (ctx.balanceOf(ctx.self, 'USDX') < amount) {
      throw new Error('contract USDX balance cannot cover fee withdrawal');
    }

    const nextWithdrawn = safeAdd(s.withdrawnFees, amount, 'withdrawnFees');
    s.accruedFees = safeSub(s.accruedFees, amount, 'accruedFees');
    s.withdrawnFees = nextWithdrawn;

    ctx.transfer(s.feeCollector, 'USDX', amount);
    ctx.emit('FeesWithdrawn', { feeCollector: s.feeCollector, amount });
    return amount;
  },

  /**
   * Read-only inspection of one option including its derived live phase at ctx.now.
   */
  getOption(ctx, optionId) {
    const s = readStateView(ctx.storage);
    const option = getStoredOption(s, optionId);
    return {
      ...option,
      phase: derivePhase(option, ctx.now),
    };
  },

  /**
   * Read-only desk summary: locked collateral, fee accounting, and exercise volume.
   */
  getDeskStats(ctx) {
    const s = readStateView(ctx.storage);
    let offered = 0;
    let active = 0;
    let exercised = 0;
    let expired = 0;
    let cancelled = 0;
    for (const key of Object.keys(s.options)) {
      const o = own(s.options, key);
      if (!o) continue;
      if (o.status === 'offered') offered += 1;
      else if (o.status === 'active') active += 1;
      else if (o.status === 'exercised') exercised += 1;
      else if (o.status === 'expired') expired += 1;
      else if (o.status === 'cancelled') cancelled += 1;
    }
    return {
      configured: s.configured,
      feeCollector: s.feeCollector,
      feeBps: s.feeBps,
      totalOptions: s.nextOptionId,
      counts: { offered, active, exercised, expired, cancelled },
      lockedGoldx: s.lockedGoldx,
      lockedUsdx: s.lockedUsdx,
      accruedFees: s.accruedFees,
      withdrawnFees: s.withdrawnFees,
      totalFeesEarned: s.totalFeesEarned,
      totalPremiumVolume: s.totalPremiumVolume,
      totalExerciseGold: s.totalExerciseGold,
      totalExerciseUsdx: s.totalExerciseUsdx,
    };
  },
};

export const invariants = [
  {
    name: 'usdx-collateral-solvency',
    description: 'USDX held by the desk covers all open put collateral plus unclaimed fees, and lockedUsdx matches open put notional exactly.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const options = own(s, 'options') ?? {};
      let expectedLocked = 0n;
      for (const key of Object.keys(options)) {
        const o = own(options, key);
        if (!o) return false;
        if (o.kind !== 'put') continue;
        if (o.status !== 'offered' && o.status !== 'active') continue;
        if (!isNonNegInt(o.remaining) || !isPosInt(o.strikePrice)) return false;
        expectedLocked += BigInt(o.remaining) * BigInt(o.strikePrice);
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
    name: 'goldx-collateral-solvency',
    description: 'GOLDX held by the desk covers all open call collateral, and lockedGoldx matches open call remaining quantities exactly.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const options = own(s, 'options') ?? {};
      let expectedLocked = 0n;
      for (const key of Object.keys(options)) {
        const o = own(options, key);
        if (!o) return false;
        if (o.kind !== 'call') continue;
        if (o.status !== 'offered' && o.status !== 'active') continue;
        if (!isNonNegInt(o.remaining)) return false;
        expectedLocked += BigInt(o.remaining);
      }
      const lockedGoldx = own(s, 'lockedGoldx') ?? 0;
      if (!isNonNegInt(lockedGoldx)) return false;
      if (BigInt(lockedGoldx) !== expectedLocked) return false;
      const held = balance(state, address, 'GOLDX');
      return BigInt(held) >= expectedLocked;
    },
  },
  {
    name: 'option-lifecycle-conservation',
    description: 'Every option has valid ordering createdAt < expiryAt < windowEnd, conserves amount = exercised + remaining + reclaimed + cancelled, and obeys strict status/holder transitions.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const options = own(s, 'options') ?? {};
      for (const key of Object.keys(options)) {
        const o = own(options, key);
        if (!o) return false;
        if (o.kind !== 'call' && o.kind !== 'put') return false;
        if (typeof o.writer !== 'string' || o.writer.length === 0 || o.writer === address) return false;
        if (!isPosInt(o.amount) || !isPosInt(o.strikePrice) || !isPosInt(o.premium)) return false;
        if (!isNonNegInt(o.exercised) || !isNonNegInt(o.remaining) || !isNonNegInt(o.reclaimed) || !isNonNegInt(o.cancelled)) {
          return false;
        }
        if (!isNonNegInt(o.createdAt) || !isPosInt(o.expiryAt) || !isPosInt(o.windowEnd)) return false;
        if (!(o.createdAt < o.expiryAt && o.expiryAt < o.windowEnd)) return false;

        const sum = BigInt(o.exercised) + BigInt(o.remaining) + BigInt(o.reclaimed) + BigInt(o.cancelled);
        if (sum !== BigInt(o.amount)) return false;

        if (o.status === 'offered') {
          if (o.holder !== null || o.remaining !== o.amount || o.exercised !== 0 || o.reclaimed !== 0 || o.cancelled !== 0) {
            return false;
          }
        } else if (o.status === 'active') {
          if (typeof o.holder !== 'string' || o.holder.length === 0 || o.holder === o.writer || o.holder === address) {
            return false;
          }
          if (o.remaining <= 0 || o.reclaimed !== 0 || o.cancelled !== 0) return false;
        } else if (o.status === 'exercised') {
          if (typeof o.holder !== 'string' || o.holder.length === 0 || o.holder === o.writer || o.holder === address) {
            return false;
          }
          if (o.remaining !== 0 || o.exercised !== o.amount || o.reclaimed !== 0 || o.cancelled !== 0) return false;
        } else if (o.status === 'expired') {
          if (o.remaining !== 0 || o.reclaimed <= 0 || o.cancelled !== 0) return false;
          if (o.holder === null && o.exercised !== 0) return false;
          if (o.holder !== null && (typeof o.holder !== 'string' || o.holder.length === 0 || o.holder === o.writer || o.holder === address)) {
            return false;
          }
        } else if (o.status === 'cancelled') {
          if (o.holder !== null || o.remaining !== 0 || o.exercised !== 0 || o.reclaimed !== 0 || o.cancelled !== o.amount) {
            return false;
          }
        } else {
          return false;
        }
      }
      return true;
    },
  },
  {
    name: 'desk-accounting-reconciles',
    description: 'Accrued plus withdrawn fees equal totalFeesEarned, fees never exceed premium volume, and cumulative exercised GOLDX and USDX notional match every option record.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const options = own(s, 'options') ?? {};
      const configured = own(s, 'configured') ?? false;
      const feeCollector = own(s, 'feeCollector') ?? null;
      const feeBps = own(s, 'feeBps') ?? 0;
      const nextOptionId = own(s, 'nextOptionId') ?? 0;
      const accruedFees = own(s, 'accruedFees') ?? 0;
      const withdrawnFees = own(s, 'withdrawnFees') ?? 0;
      const totalFeesEarned = own(s, 'totalFeesEarned') ?? 0;
      const totalPremiumVolume = own(s, 'totalPremiumVolume') ?? 0;
      const totalExerciseGold = own(s, 'totalExerciseGold') ?? 0;
      const totalExerciseUsdx = own(s, 'totalExerciseUsdx') ?? 0;

      if (typeof configured !== 'boolean') return false;
      if (!isNonNegInt(feeBps) || feeBps > MAX_FEE_BPS) return false;
      if (!configured) {
        if (feeCollector !== null || feeBps !== 0 || totalFeesEarned !== 0) return false;
      } else if (typeof feeCollector !== 'string' || feeCollector.length === 0 || feeCollector === address) {
        return false;
      }

      if (
        !isNonNegInt(nextOptionId) ||
        !isNonNegInt(accruedFees) ||
        !isNonNegInt(withdrawnFees) ||
        !isNonNegInt(totalFeesEarned) ||
        !isNonNegInt(totalPremiumVolume) ||
        !isNonNegInt(totalExerciseGold) ||
        !isNonNegInt(totalExerciseUsdx)
      ) {
        return false;
      }

      const keys = Object.keys(options);
      if (keys.length !== nextOptionId) return false;

      let exercisedGold = 0n;
      let exercisedUsdx = 0n;
      let purchasedPremium = 0n;
      for (let i = 0; i < nextOptionId; i += 1) {
        const o = own(options, String(i));
        if (!o || o.id !== i) return false;
        if (!isNonNegInt(o.exercised) || !isPosInt(o.strikePrice) || !isPosInt(o.premium)) return false;
        exercisedGold += BigInt(o.exercised);
        exercisedUsdx += BigInt(o.exercised) * BigInt(o.strikePrice);
        if (o.holder !== null) {
          purchasedPremium += BigInt(o.premium);
        }
      }

      return (
        BigInt(accruedFees) + BigInt(withdrawnFees) === BigInt(totalFeesEarned) &&
        BigInt(totalFeesEarned) <= BigInt(totalPremiumVolume) &&
        purchasedPremium === BigInt(totalPremiumVolume) &&
        exercisedGold === BigInt(totalExerciseGold) &&
        exercisedUsdx === BigInt(totalExerciseUsdx)
      );
    },
  },
];

/**
 * Runs a full realistic options desk lifecycle: configure fees -> write call,
 * put, and cancellable call -> cancel unsold offer -> buy call and put ->
 * transfer call on secondary market -> advance into exercise window -> partial
 * and full call exercise plus partial put exercise -> advance past window ->
 * permissionless expiry reclaim -> withdraw fees -> read-only queries.
 * Leaves a live written option on the desk with all 4 invariants holding.
 */
export function normalUse(chain, address) {
  chain.fund('alice', 'GOLDX', 300);
  chain.fund('alice', 'USDX', 15000);
  chain.fund('bob', 'USDX', 25000);
  chain.fund('bob', 'GOLDX', 100);
  chain.fund('carol', 'USDX', 20000);
  chain.fund('carol', 'GOLDX', 100);

  // Configure 100 bps (1.00%) protocol fee on option premiums routed to treasury.
  run(chain, 'admin', address, 'configure', 'treasury', 100);

  // Alice writes a 100 GOLDX call @ strike 50 USDX (premium 400, expiry +600s, window 300s).
  const call1 = run(chain, 'alice', address, 'writeOption', 'call', 100, 50, 400, 600, 300);

  // Bob writes an 80 GOLDX put @ strike 45 USDX (locks 3600 USDX, premium 300).
  const put1 = run(chain, 'bob', address, 'writeOption', 'put', 80, 45, 300, 600, 300);

  // Alice writes a second call and cancels it before anyone buys.
  const call2 = run(chain, 'alice', address, 'writeOption', 'call', 40, 60, 200, 600, 300);
  run(chain, 'alice', address, 'cancelOffer', call2.optionId);

  // Bob buys Alice's call and transfers it to Carol; Carol buys Bob's put.
  run(chain, 'bob', address, 'buyOption', call1.optionId);
  run(chain, 'bob', address, 'transferOption', call1.optionId, 'carol');
  run(chain, 'carol', address, 'buyOption', put1.optionId);

  // Advance clock into the exercise window [600, 900).
  chain.advance(600);

  // Carol exercises the call in two tranches (60 + 40 = full exercise).
  run(chain, 'carol', address, 'exercise', call1.optionId, 60);
  run(chain, 'carol', address, 'exercise', call1.optionId, 40);

  // Carol partially exercises 50 of her 80 GOLDX put, leaving 30 GOLDX unexercised.
  run(chain, 'carol', address, 'exercise', put1.optionId, 50);

  // Advance past windowEnd (900s); Alice permissionlessly reclaims Bob's unexercised put collateral.
  chain.advance(300);
  run(chain, 'alice', address, 'reclaimExpired', put1.optionId);

  // Alice writes a fresh live call offer so the desk holds active collateral at the end.
  const liveCall = run(chain, 'alice', address, 'writeOption', 'call', 50, 55, 250, 1200, 300);

  // Treasury withdraws part of the accrued premium fees and queries desk state.
  run(chain, 'treasury', address, 'withdrawFees', 5);
  run(chain, 'carol', address, 'getOption', liveCall.optionId);
  run(chain, 'bob', address, 'getDeskStats');
}

// ---------------------------------------------------------------------------
// Internal helpers

function ensureState(ctx) {
  const s = ctx.storage;
  if (own(s, 'configured') === undefined) s.configured = false;
  if (own(s, 'feeCollector') === undefined) s.feeCollector = null;
  if (own(s, 'feeBps') === undefined) s.feeBps = 0;
  if (own(s, 'nextOptionId') === undefined) s.nextOptionId = 0;
  if (own(s, 'options') === undefined) s.options = {};
  if (own(s, 'lockedGoldx') === undefined) s.lockedGoldx = 0;
  if (own(s, 'lockedUsdx') === undefined) s.lockedUsdx = 0;
  if (own(s, 'accruedFees') === undefined) s.accruedFees = 0;
  if (own(s, 'withdrawnFees') === undefined) s.withdrawnFees = 0;
  if (own(s, 'totalFeesEarned') === undefined) s.totalFeesEarned = 0;
  if (own(s, 'totalPremiumVolume') === undefined) s.totalPremiumVolume = 0;
  if (own(s, 'totalExerciseGold') === undefined) s.totalExerciseGold = 0;
  if (own(s, 'totalExerciseUsdx') === undefined) s.totalExerciseUsdx = 0;
  return s;
}

function readStateView(storage) {
  return {
    configured: own(storage, 'configured') ?? false,
    feeCollector: own(storage, 'feeCollector') ?? null,
    feeBps: own(storage, 'feeBps') ?? 0,
    nextOptionId: own(storage, 'nextOptionId') ?? 0,
    options: own(storage, 'options') ?? {},
    lockedGoldx: own(storage, 'lockedGoldx') ?? 0,
    lockedUsdx: own(storage, 'lockedUsdx') ?? 0,
    accruedFees: own(storage, 'accruedFees') ?? 0,
    withdrawnFees: own(storage, 'withdrawnFees') ?? 0,
    totalFeesEarned: own(storage, 'totalFeesEarned') ?? 0,
    totalPremiumVolume: own(storage, 'totalPremiumVolume') ?? 0,
    totalExerciseGold: own(storage, 'totalExerciseGold') ?? 0,
    totalExerciseUsdx: own(storage, 'totalExerciseUsdx') ?? 0,
  };
}

function releaseRemainingCollateral(s, option) {
  const rem = option.remaining;
  if (option.kind === 'call') {
    s.lockedGoldx = safeSub(s.lockedGoldx, rem, 'lockedGoldx');
    return { token: 'GOLDX', amount: rem };
  }
  const escrowBig = BigInt(rem) * BigInt(option.strikePrice);
  const amount = toSafe(escrowBig, 'USDX collateral refund');
  s.lockedUsdx = toSafe(BigInt(s.lockedUsdx) - escrowBig, 'lockedUsdx');
  return { token: 'USDX', amount };
}

function derivePhase(option, now) {
  if (option.status === 'exercised' || option.status === 'expired' || option.status === 'cancelled') {
    return option.status;
  }
  if (option.status === 'offered') {
    return now < option.expiryAt ? 'offered' : 'reclaimable';
  }
  if (now < option.expiryAt) return 'active';
  if (now < option.windowEnd) return 'exercisable';
  return 'reclaimable';
}

function getStoredOption(s, optionId) {
  requireNonNegativeSafeInt(optionId, 'optionId');
  const key = String(normalizeZero(optionId));
  if (!Object.hasOwn(s.options, key)) {
    throw new Error(`option ${optionId} does not exist`);
  }
  return s.options[key];
}

function parseKind(kind) {
  if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) {
    throw new TypeError("kind must be 'call' or 'put'");
  }
  return kind;
}

function requireNotSelf(ctx) {
  if (ctx.sender === ctx.self) {
    throw new Error('the options contract cannot call itself');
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

function normalizeZero(n) {
  return n === 0 ? 0 : n;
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
