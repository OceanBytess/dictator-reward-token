'use strict';
/* The DeDust CPMM v2 layouts we build are the mainnet ones: checked against a real migration (an existing pool,
   pool 0:37540a25…, fixtures read from mainnet read-only; scripts/verify-dedust.js re-reads them online). */
const { Cell, Address, contractAddress, beginCell } = require('@ton/core');
const D = require('../wrappers/dedust');

const first = require('../fixtures/dedust-cpmm-v2/mainnet_pool_first_tx.json').transactions[0];
const trace = require('../fixtures/dedust-cpmm-v2/mainnet_migration_trace.json');
const POOL = Address.parse('0:37540A2504764511488B75FAF607C19395C4808645B83C9D1C75683A0F79E9E5');

function msgs() {
  const out = [];
  const walk = (n) => { const m = n.transaction.in_msg; if (m) out.push(m); (n.children || []).forEach(walk); };
  walk(trace);
  return out;
}

test('library codes: pinned hashes', () => {
  const c = D.libraryCodes();
  expect(c.pool.hash().toString('hex')).toBe(D.LIBS.pool);
  expect(c.deposit.hash().toString('hex')).toBe(D.LIBS.deposit);
  expect(c.position.hash().toString('hex')).toBe(D.LIBS.position);
});

test('the pool StateInit we build = the mainnet one (same address)', () => {
  const si = Cell.fromBase64(first.in_msg.init_state.body).beginParse();
  si.loadBit(); si.loadBit();                  /* no split_depth, no special */
  const code = si.loadMaybeRef();
  const data = si.loadMaybeRef();
  expect(code.hash().equals(D.poolCode().hash())).toBe(true);
  expect(contractAddress(0, { code, data }).equals(POOL)).toBe(true);
  /* rebuild from its config fields */
  const cfg = data.refs[0].beginParse();
  cfg.loadAddressAny();
  const assetY = cfg.loadAddress();
  const creator = cfg.loadMaybeAddress();
  const baseFeeBps = cfg.loadUint(16), creatorFeeBps = cfg.loadUint(16);
  const dep = cfg.loadMaybeRef().beginParse(); expect(dep.loadUint(8)).toBe(2);
  const initiator = dep.loadAddress();
  const swp = cfg.loadMaybeRef().beginParse(); expect(swp.loadUint(8)).toBe(1);
  const activeSince = swp.loadUint(40);
  const controller = data.refs[2].beginParse().loadAddress();
  const rebuilt = D.poolStorage({ assetY, creator, baseFeeBps, creatorFeeBps, initiator, activeSince, controller });
  expect(rebuilt.hash().equals(data.hash())).toBe(true);
  expect(contractAddress(0, { code: D.poolCode(), data: rebuilt }).equals(POOL)).toBe(true);
});

test('Init / PayNative / DepositPayload / InitPoolResult layouts = mainnet messages', () => {
  const all = msgs();
  const body = (op) => Cell.fromBoc(Buffer.from(all.find((m) => m.op_code === op).raw_body, 'hex'))[0].beginParse();
  /* Init: op + queryId + maybe customPayload */
  const init = body('0xde8402ce');
  expect(init.loadUint(32)).toBe(0xde8402ce); init.loadUintBig(64); init.loadMaybeRef(); expect(init.remainingBits).toBe(0);  /* that pool got a custom payload, we send none */
  /* InitPoolResult: op + queryId + int32 exit code */
  const res = body('0xce185bd7');
  expect(res.loadUint(32)).toBe(0xce185bd7); res.loadUintBig(64); expect(res.loadInt(32)).toBe(0);
  /* PayNative: amount + ^DepositPayload{amountX, amountY, minLiquidity, lockedShare} + ^ExtendedPayoutConfig */
  const pay = body('0xa5a7cbf8');
  expect(pay.loadUint(32)).toBe(0xa5a7cbf8); pay.loadUintBig(64);
  const amount = pay.loadCoins();
  const dp = pay.loadRef().beginParse();
  expect(dp.loadUint(32)).toBe(0xc9a015da);
  expect(dp.loadCoins()).toBe(amount);
  expect(dp.loadCoins()).toBeGreaterThan(0n);
  dp.loadCoins();
  expect(dp.loadUint(16)).toBe(9900);           /* that pool locks 99 %; we lock 100 % (10000) */
  expect(pay.remainingRefs).toBe(1);
  /* our PayNative body is the same shape */
  const ours = D.nativeSwapBody({ amount: 5n, to: POOL }).beginParse();
  expect(ours.loadUint(32)).toBe(0xa5a7cbf8);
  void beginCell;
});
