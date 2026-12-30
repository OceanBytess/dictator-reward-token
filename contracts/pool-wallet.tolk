// Dictator Reward: the DTR wallet of the official DeDust pool (one, deployed by the master). All the tax logic is here:
// - SELL: DTR arriving for the pool. 18 % is kept in taxBalance, the pool sees and trades the other 82 %.
// - BUY: DTR the pool pays out. 12 % is kept in taxBalance, the buyer receives 88 %.
// - FlushTax (anyone): burns 10 % of taxBalance and sends 90 % to the rewards contract.
// Not taxed: the rewards contract's own sales, and the team wallet's liquidity deposit when 100 % of the LP is locked
// forever (or its refund, if DeDust refuses it).
// Refused sells: DeDust gives back the DTR of a refused swap (slippage) with a transfer that looks like a buy. A SellGuard
// remembers every pending swap, so a refused one returns the full gross amount, tax included.
tolk 1.5

import "@stdlib/gas-payments"
import "common"

const GAS_PAYOUT = 45000

type PoolWalletMessage = AskToTransfer | InternalTransferStep | FlushTax | ReturnExcessesBack | PoolWalletInit
type PoolWalletBounce = InternalTransferStep | BurnNotificationForMinter

fun PoolWalletStorage.load(): PoolWalletStorage {
    return PoolWalletStorage.fromCell(contract.getData());
}

fun PoolWalletStorage.save(self) {
    contract.setData(self.toCell());
}

fun holderWallet(s: PoolWalletStorage, owner: address): AutoDeployAddress {
    assert (s.holders != null) throw ERR_STATE;
    val h = s.holders!.load();
    return walletDeploy(owner, h.cfg, h.code);
}

// a payout, a flush or a burn that could not be delivered: the pool has already written those DTR off, so they go to the tax
fun onBouncedMessage(in: InMessageBounced) {
    in.bouncedBody.skipBouncedPrefix();
    val msg = lazy PoolWalletBounce.fromSlice(in.bouncedBody);
    val amount = match (msg) {
        InternalTransferStep => msg.jettonAmount,
        BurnNotificationForMinter => msg.jettonAmount,
    };
    var s = PoolWalletStorage.load();
    s.taxBalance += amount;
    s.save();
}

fun onInternalMessage(in: InMessage) {
    val msg = lazy PoolWalletMessage.fromSlice(in.body);
    match (msg) {
        PoolWalletInit => {
            var s = PoolWalletStorage.load();
            assert (in.senderAddress == s.ids.load().minter && s.holders == null) throw ERR_UNAUTHORIZED;
            val h: HolderWallets = { cfg: msg.cfg, code: msg.walletCode };
            s.holders = h.toCell();
            s.save();
        }

        InternalTransferStep => {
            // DTR for the pool, only from a holder's wallet (the master never mints here)
            var s = PoolWalletStorage.load();
            assert (msg.transferInitiator != null) throw ERR_UNAUTHORIZED;
            val seller = msg.transferInitiator!;
            assert (in.senderAddress == holderWallet(s, seller).calculateAddress()) throw ERR_UNAUTHORIZED;
            val ids = s.ids.load();
            var tax: coins = 0;
            var notifyId = msg.queryId;
            var payload: slice = msg.forwardPayload;
            if (seller == s.rewards) {
                // the tax being sold for GRAM: not taxed again
            } else if (seller == ids.team && isLockedDeposit(msg.forwardPayload)) {
                assert (msg.forwardTonAmount >= MIN_SELL_FORWARD) throw ERR_VALUE;     // enough to come back if refused
            } else {
                tax = min(ceilBps(msg.jettonAmount, SELL_TAX_BPS), msg.jettonAmount);
                val guarded = guardSwap(msg.forwardPayload, msg.forwardTonAmount);
                assert (msg.jettonAmount > tax) throw ERR_ZERO;
                pruneGuards(mutate s);
                // ids sort by expiry; the random part must be unpredictable: a buyer who knew the id could pass a buy off as
                // the refund of a sell
                val expiresAt = (blockchain.now() + GUARD_TTL) as uint32;
                random.initialize();
                notifyId = (((expiresAt >> 10) << 40) | (random.uint256() & 0xFFFFFFFFFF)) as uint64;
                s.guards.set(notifyId, {
                    net: msg.jettonAmount - tax, tax: tax, queryId: msg.queryId, expiresAt: expiresAt,
                    excessesTo: guarded.excessesTo == null ? seller : guarded.excessesTo,        // DeDust: null = the initiator
                });
                payload = beginCell().storeBool(true).storeRef(guarded.payload).toSlice();
            }
            val net = msg.jettonAmount - tax;
            s.jettonBalance += net;
            s.save();
            // the pool gets the secret id, everybody else the seller's own query id
            if (msg.forwardTonAmount > 0) {
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: msg.forwardTonAmount,
                    dest: ids.pool,
                    body: TransferNotificationForRecipient { queryId: notifyId, jettonAmount: net, transferInitiator: seller, forwardPayload: payload }
                }).send(SEND_MODE_PAY_FEES_SEPARATELY);
            }
            if (msg.sendExcessesTo != null) {
                returnRest(in.valueCoins, msg.sendExcessesTo!, msg.queryId);
            }
        }

        AskToTransfer => {
            // the pool pays DTR out
            var s = PoolWalletStorage.load();
            val ids = s.ids.load();
            assert (in.senderAddress == ids.pool) throw ERR_UNAUTHORIZED;
            assert (msg.transferRecipient.getWorkchain() == BASECHAIN) throw ERR_PARAMS;
            assert (s.jettonBalance >= msg.jettonAmount) throw ERR_BALANCE;
            assert (in.valueCoins > msg.forwardTonAmount + (msg.forwardTonAmount > 0 ? 2 : 1) * in.originalForwardFee
                + calculateGasFee(BASECHAIN, GAS_PAYOUT) + WALLET_STORAGE) throw ERR_VALUE;

            var sendAmount = msg.jettonAmount;
            var excessesTo = msg.sendExcessesTo;
            var queryId = msg.queryId;
            var refund = false;
            val g = s.guards.get(msg.queryId);
            if (g.isFound) {
                val guard = g.loadValue();
                if (guard.net > 0 && guard.net == msg.jettonAmount && blockchain.now() <= guard.expiresAt) {
                    // refused swap: gross amount back, no tax. The guard is used up, but kept until the pool's unused gas
                    // arrives: it goes on to the seller
                    refund = true;
                    s.guards.set(msg.queryId, { net: 0, tax: 0, queryId: guard.queryId, expiresAt: guard.expiresAt, excessesTo: guard.excessesTo });
                    sendAmount = guard.net + guard.tax;
                    queryId = guard.queryId;
                    excessesTo = guard.excessesTo;
                }
            }
            // DTR paid out to the pool itself would land in a wallet nobody can use: they become rewards instead
            val to = msg.transferRecipient == ids.pool ? s.rewards : msg.transferRecipient;
            // a swap can never take the whole reserve: all of it back to the team = its first deposit refused
            val depositRefused = msg.transferRecipient == ids.team && msg.jettonAmount == s.jettonBalance;
            if (!refund && !depositRefused && to != s.rewards) {
                val tax = min(ceilBps(msg.jettonAmount, BUY_TAX_BPS), msg.jettonAmount);
                s.taxBalance += tax;
                sendAmount = msg.jettonAmount - tax;
            }
            s.jettonBalance -= msg.jettonAmount;
            s.save();
            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                value: 0,
                dest: holderWallet(s, to),
                body: InternalTransferStep {
                    queryId: queryId,
                    jettonAmount: sendAmount,
                    transferInitiator: ids.pool,
                    sendExcessesTo: excessesTo,
                    forwardTonAmount: msg.forwardTonAmount,
                    forwardPayload: msg.forwardPayload,
                }
            }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }

        FlushTax => {
            var s = PoolWalletStorage.load();
            assert (s.taxBalance > 0) throw ERR_ZERO;
            assert (in.valueCoins >= FLUSH_GAS) throw ERR_VALUE;
            val ids = s.ids.load();
            val burn = mulDivFloor(s.taxBalance, BURN_SHARE_BPS, BPS);
            val rest = s.taxBalance - burn;
            s.taxBalance = 0;
            s.save();
            if (burn > 0) {
                createMessage({
                    bounce: BounceMode.Only256BitsOfBody,
                    value: FLUSH_PART,
                    dest: ids.minter,
                    body: BurnNotificationForMinter { queryId: msg.queryId, jettonAmount: burn, burnInitiator: ids.pool, sendExcessesTo: in.senderAddress }
                }).send(SEND_MODE_PAY_FEES_SEPARATELY);
            }
            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                value: FLUSH_PART,
                dest: holderWallet(s, s.rewards),
                body: InternalTransferStep {
                    queryId: msg.queryId,
                    jettonAmount: rest,
                    transferInitiator: ids.pool,
                    sendExcessesTo: in.senderAddress,
                    forwardTonAmount: 0,
                    forwardPayload: beginCell().storeBool(false).toSlice(),
                }
            }).send(SEND_MODE_PAY_FEES_SEPARATELY);
            returnRest(in.valueCoins, in.senderAddress, msg.queryId);
        }

        ReturnExcessesBack => {
            // the pool finished a swap: the tax of a pending sell becomes final, the unused gas goes on to the seller
            var s = PoolWalletStorage.load();
            if (in.senderAddress == s.ids.load().pool) {
                val g = s.guards.get(msg.queryId);
                if (g.isFound) {
                    val guard = g.loadValue();
                    s.guards.delete(msg.queryId);
                    s.taxBalance += guard.tax;
                    s.save();
                    if (guard.excessesTo != null) {
                        returnRest(in.valueCoins, guard.excessesTo!, guard.queryId);
                    }
                }
            }
        }

        else => {
            assert (in.body.isEmpty()) throw ERR_UNKNOWN_OP;
        }
    }
}

fun returnRest(msgValue: coins, to: address, queryId: uint64) {
    reserveGramsOnBalance(max(contract.getOriginalBalance() - msgValue, WALLET_STORAGE), RESERVE_MODE_AT_MOST);
    createMessage({ bounce: BounceMode.NoBounce, value: 0, dest: to, body: ReturnExcessesBack { queryId: queryId } })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}

// the content of a jetton forward payload (Either inline / ref)
fun payloadBody(payload: slice): slice {
    var p = payload;
    return p.loadBool() ? p.loadRef().beginParse() : p;
}

// the team's liquidity deposit, only with 100 % of the LP locked forever
fun isLockedDeposit(payload: slice): bool {
    if (forwardPayloadOp(payload) != OP_DEDUST_V2_PAY_JETTON) {
        return false;
    }
    val pay = DedustPayJetton.fromSlice(payloadBody(payload));
    val p = pay.paymentPayload.beginParse();
    if (p.remainingBitsCount() < 32 || p.preloadUint(32) != 0xc9a015da) {
        return false;
    }
    return DedustDepositPayload.fromCell(pay.paymentPayload).lockedLiquidityShare == FULL_LOCK;
}

// Safety net: every guard is closed by the pool's answer. Should one ever stay open, the next sells remove it after GUARD_TTL,
// so the dictionary cannot be filled up.
fun pruneGuards(mutate s: PoolWalletStorage) {
    var left = 3;
    while (left > 0) {
        val g = s.guards.findFirst();
        if (!g.isFound) {
            return;
        }
        val guard = g.loadValue();
        if (blockchain.now() <= guard.expiresAt) {
            return;
        }
        s.taxBalance += guard.tax;
        s.guards.delete(g.getKey());
        left -= 1;
    }
}

fun isBasechainOrNone(a: address?): bool {
    return a == null || a!.getWorkchain() == BASECHAIN;
}

struct GuardedSwap {
    payload: cell
    excessesTo: address?
}

// Only a plain one-hop swap can enter the pool. The message is rebuilt field by field, so DeDust can always read it (one it
// cannot read would leave its guard open), without partner / referrer fees, and the pool returns its unused gas to its own DTR wallet, which
// tells us that the swap is over (DeDust sends a refused swap's DTR first, the unused gas after).
// Everything else (multi-hop, custom payloads, other people's liquidity, plain transfers to the pool) is refused here: the DTR
// bounce back whole. Inside the pool, a refusal of those could not be told from a buy and would be taxed twice, or lost.
fun guardSwap(payload: slice, forwardTon: coins): GuardedSwap {
    assert (forwardPayloadOp(payload) == OP_DEDUST_V2_PAY_JETTON) throw ERR_NOT_A_SWAP;
    val pay = DedustPayJetton.fromSlice(payloadBody(payload));
    val p = pay.paymentPayload.beginParse();
    assert (p.remainingBitsCount() >= 32 && p.preloadUint(32) == 0xc442500f) throw ERR_NOT_A_SWAP;
    val swap = DedustSwapPayload.fromCell(pay.paymentPayload);
    var out = pay.payoutConfig.load();
    assert (swap.next == null && out.fulfill.payload == null && out.reject.payload == null) throw ERR_NOT_A_SWAP;
    assert (isBasechainOrNone(out.fulfill.destination) && isBasechainOrNone(out.reject.destination)) throw ERR_PARAMS;
    assert (forwardTon >= MIN_SELL_FORWARD + out.fulfill.extraGas + out.reject.extraGas) throw ERR_VALUE;
    val excessesTo = out.excessesTo;
    out.excessesTo = contract.getAddress();
    val clean: DedustSwapPayload = { minimalAmountOut: swap.minimalAmountOut, deadline: swap.deadline, next: null, partnerAndReferrer: beginCell().storeUint(0, 2).toSlice() };
    val rebuilt: DedustPayJetton = { paymentPayload: clean.toCell(), payoutConfig: out.toCell() };
    return { payload: rebuilt.toCell(), excessesTo: excessesTo };
}

// ---------- getters ----------
struct JettonWalletDataReply {
    jettonBalance: coins
    ownerAddress: address
    minterAddress: address
    jettonWalletCode: cell
}

get fun get_wallet_data(): JettonWalletDataReply {
    val s = PoolWalletStorage.load();
    val ids = s.ids.load();
    return { jettonBalance: s.jettonBalance, ownerAddress: ids.pool, minterAddress: ids.minter, jettonWalletCode: contract.getCode() };
}

struct TaxDataReply {
    taxBalance: coins
    buyTaxBps: int
    sellTaxBps: int
    pool: address
    rewards: address
    team: address
    pendingSells: bool
}

get fun get_tax_data(): TaxDataReply {
    val s = PoolWalletStorage.load();
    val ids = s.ids.load();
    return { taxBalance: s.taxBalance, buyTaxBps: BUY_TAX_BPS, sellTaxBps: SELL_TAX_BPS, pool: ids.pool, rewards: s.rewards, team: ids.team, pendingSells: !s.guards.isEmpty() };
}
