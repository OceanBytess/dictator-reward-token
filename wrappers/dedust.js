'use strict';
/* DeDust CPMM v2 for the sandbox: the three mainnet library codes (pool, deposit, position) pinned in
   fixtures/dedust-cpmm-v2 (read from mainnet, hashes checked here and by scripts/verify-dedust.js), the pool address
   of DTR (the same PoolStorage the master builds) and the swap messages (layouts of @dedust/kit 0.0.4). */
const fs = require('fs');
const path = require('path');
const { beginCell, Cell, Dictionary, contractAddress } = require('@ton/core');
const abi = require('@dedust/kit/dist/cpmm-v2/abi');

const DIR = path.join(__dirname, '..', 'fixtures', 'dedust-cpmm-v2');
const LIBS = {
  pool: '6045e67b617e73486aac445cfcad0dbead6d315ccc8f4aede3f2e23ad14da4b0',
  deposit: '2cac3fddd30969d08df036067108c6e7d69780a9459d931d2eb63d95d5ff6825',
  position: 'dd82f24db614798ee7c579f8b3f07f0645d06d65cede368d80d0d74b180d2dd6'
};

function libraryCodes() {
  const out = {};
  for (const [k, h] of Object.entries(LIBS)) {
    const c = Cell.fromBoc(fs.readFileSync(path.join(DIR, `${k}.boc`)))[0];
    if (c.hash().toString('hex') !== h) throw new Error(`fixture ${k}.boc: hash mismatch`);
    out[k] = c;
  }
  return out;
}

/* sandbox `blockchain.libs`: hash -> code */
function libsCell() {
  const d = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  for (const c of Object.values(libraryCodes())) d.set(BigInt('0x' + c.hash().toString('hex')), c);
  return beginCell().storeDictDirect(d).endCell();
}

/* exotic library cell = the pool "code" (what the master stores and deploys with) */
const libRef = (hex) => beginCell().storeUint(2, 8).storeBuffer(Buffer.from(hex, 'hex')).endCell({ exotic: true });
const poolCode = () => libRef(LIBS.pool);

/* pool config of a launch: native / token, no creator fee, deposits reserved to the master, fees in GRAM.
   Built by hand: on mainnet the two activations are Maybe ^Cell (checked on an existing pool StateInit), while
   @dedust/kit 0.0.4 PoolConfig.store writes them inline (its own load() reads refs), so the kit gives a wrong address. */
function poolConfigCell({ assetY, creator = null, baseFeeBps = 50, creatorFeeBps = 0, initiator, activeSince = 0 }) {
  return beginCell()
    .storeAddress(null).storeAddress(assetY).storeAddress(creator).storeUint(baseFeeBps, 16).storeUint(creatorFeeBps, 16)
    .storeMaybeRef(beginCell().storeUint(2, 8).storeAddress(initiator).endCell())
    .storeMaybeRef(beginCell().storeUint(1, 8).storeUint(activeSince, 40).endCell())
    .storeUint(1, 2).storeDict(null).storeDict(null)
    .endCell();
}

/* initial PoolStorage of a native/jetton pool (generic: an existing mainnet pool is rebuilt with it in a test) */
function poolStorage(cfg) {
  return beginCell()
    .storeRef(poolConfigCell(cfg))
    .storeRef(beginCell().storeCoins(0).storeCoins(0).storeCoins(0).storeCoins(0).storeVarUint(0, 5).storeVarUint(0, 5).endCell())
    .storeRef(beginCell().storeAddress(cfg.controller).storeDict(null).storeDict(null).storeDict(null).endCell())
    .storeDict(null).storeUint(0, 2).storeBit(0).storeBit(0).storeCoins(0).storeCoins(0).storeCoins(0)
    .endCell();
}

/* DTR: no creator fee, first deposit reserved to the team wallet, controller = the master (it has no code to use it) */
const dtrPoolStorage = (master, team) => poolStorage({ assetY: master, baseFeeBps: 50, initiator: team, controller: master });
const dtrPoolAddress = (master, team) => contractAddress(0, { code: poolCode(), data: dtrPoolStorage(master, team) });

const swapPayload = (minOut, deadline = 0) => abi.SwapPayload.createCell({ minimalAmountOut: minOut, deadline });
const payout = (to) => abi.ExtendedPayoutConfig.create({ fulfill: abi.PayoutOptions.create({ destination: to }), reject: abi.PayoutOptions.create({ destination: to }), excessesTo: to });

/* GRAM -> token: PayNative to the pool */
const nativeSwapBody = ({ amount, minOut = 0n, to, queryId = 0n }) =>
  abi.PayNative.createCell({ queryId, amount, paymentPayload: swapPayload(minOut), payoutConfig: payout(to) });

/* token -> GRAM: forward payload of a jetton transfer to the pool */
/* any swap / payout config, for the tests of unusual sells */
const customSwapPayload = ({ swap = {}, fulfill = {}, reject = {}, excessesTo }) => beginCell().store(abi.PayJetton.store(abi.PayJetton.create({
  paymentPayload: abi.SwapPayload.createCell({ minimalAmountOut: 0n, ...swap }),
  payoutConfig: abi.ExtendedPayoutConfig.create({ fulfill: abi.PayoutOptions.create(fulfill), reject: abi.PayoutOptions.create(reject), excessesTo })
}))).endCell();
const jettonSwapPayload = ({ minOut = 0n, to }) => beginCell().store(abi.PayJetton.store(abi.PayJetton.create({ paymentPayload: swapPayload(minOut), payoutConfig: payout(to) }))).endCell();

/* liquidity deposit: two legs, GRAM (PayNative) and DTR (forward payload of a jetton transfer). lock 10000 = LP locked forever */
const depositPayload = (x, y, lock) => beginCell().store(abi.DepositPayload.store(abi.DepositPayload.create({ amountX: x, amountY: y, minimalLiquidity: 0n, lockedLiquidityShare: lock }))).endCell();
const nativeDepositBody = ({ gram, tokens, to, lock = 10000 }) => abi.PayNative.createCell({ queryId: 0n, amount: gram, paymentPayload: depositPayload(gram, tokens, lock), payoutConfig: payout(to) });
const jettonDepositPayload = ({ gram, tokens, to, lock = 10000 }) => beginCell().store(abi.PayJetton.store(abi.PayJetton.create({ paymentPayload: depositPayload(gram, tokens, lock), payoutConfig: payout(to) }))).endCell();

const initBody = () => abi.Init.createCell({});

async function poolData(provider) {
  const { stack } = await provider.get('get_pool_data', []);
  const status = stack.readNumber(), depositActive = stack.readBoolean(), swapActive = stack.readBoolean();
  stack.readCell(); stack.readCell(); stack.readCellOpt(); stack.readCellOpt(); stack.readCellOpt();
  const baseFeeBps = stack.readNumber(), reserveX = stack.readBigNumber(), reserveY = stack.readBigNumber(), liquidity = stack.readBigNumber();
  return { status, depositActive, swapActive, baseFeeBps, reserveX, reserveY, liquidity };
}

module.exports = { LIBS, libraryCodes, libsCell, poolCode, poolConfigCell, poolStorage, dtrPoolStorage, dtrPoolAddress, nativeSwapBody, jettonSwapPayload, customSwapPayload, nativeDepositBody, jettonDepositPayload, initBody, poolData, abi };
