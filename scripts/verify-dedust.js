'use strict';
/* READ-ONLY mainnet check of the DeDust CPMM v2 pins (no key, no transaction):
   1. the three library cells served by tonapi have the pinned hashes and equal the fixtures;
   2. an existing pool (a real CPMM v2 pool) runs the pinned pool library and sits at the address our builder computes
      from its own StateInit fields.
   Usage: node scripts/verify-dedust.js   (network access to tonapi.io and toncenter.com) */
const { Cell, contractAddress, Address } = require('@ton/core');
const D = require('../wrappers/dedust');

const POOL = '0:37540A2504764511488B75FAF607C19395C4808645B83C9D1C75683A0F79E9E5';

async function get(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function main() {
  const local = D.libraryCodes();
  let ok = true;
  for (const [name, hash] of Object.entries(D.LIBS)) {
    const j = await get(`https://tonapi.io/v2/blockchain/libraries/${hash}`);
    const c = Cell.fromBoc(Buffer.from(j.boc, 'hex'))[0];
    const same = c.hash().toString('hex') === hash && c.equals(local[name]);
    console.log(`${name.padEnd(9)} ${hash.slice(0, 16)}…  ${same ? 'OK' : 'MISMATCH'}`);
    ok = ok && same;
  }
  const acc = await get(`https://toncenter.com/api/v3/accountStates?address=${encodeURIComponent(POOL)}&include_boc=true`);
  const st = acc.accounts[0];
  const code = Cell.fromBase64(st.code_boc);
  const libOk = code.isExotic && code.bits.subbuffer(8, 256).toString('hex') === D.LIBS.pool;
  console.log(`existing pool code = pool library: ${libOk ? 'OK' : 'MISMATCH'}`);
  const first = require('../fixtures/dedust-cpmm-v2/mainnet_pool_first_tx.json').transactions[0];
  const si = Cell.fromBase64(first.in_msg.init_state.body).beginParse();
  si.loadBit(); si.loadBit();
  const addrOk = contractAddress(0, { code: si.loadMaybeRef(), data: si.loadMaybeRef() }).equals(Address.parse(POOL));
  console.log(`existing pool address from its StateInit: ${addrOk ? 'OK' : 'MISMATCH'}`);
  ok = ok && libOk && addrOk;
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e.message); process.exit(2); });
