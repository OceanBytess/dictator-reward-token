'use strict';
const { beginCell, Address } = require('@ton/core');
const { internal } = require('@ton/sandbox');
const { setup, received, exitOf, toNano, T, D } = require('./helpers');

const near = (a, b, tol) => expect(a > b ? a - b : b - a).toBeLessThanOrEqual(tol);
const fee = toNano('0.05');

describe('trading', () => {
  let f, u, v;
  beforeAll(async () => { f = await setup(); [u, v] = f.users; });

  test('buy: 12 % stays as tax', async () => {
    const p0 = await D.poolData(f.prov(f.pool));
    await f.buy(u, toNano('50'));
    const gross = p0.reserveY - (await D.poolData(f.prov(f.pool))).reserveY;
    const tax = T.ceilBps(gross, 1200);
    expect(await f.tokens(u.address)).toBe(gross - tax);
    expect((await f.tax()).taxBalance).toBe(tax);
    await f.checkSupply();
  });
  test('sell: 18 % stays as tax, the pool trades 82 %, gas comes back to the seller', async () => {
    const t0 = (await f.tax()).taxBalance;
    const p0 = await D.poolData(f.prov(f.pool));
    const amount = (await f.tokens(u.address)) / 4n;
    const r = await f.sell(u, amount, { queryId: 7n });
    const tax = T.ceilBps(amount, 1800);
    const t = await f.tax();
    expect(t.taxBalance - t0).toBe(tax);
    expect(t.pendingSells).toBe(false);
    const p1 = await D.poolData(f.prov(f.pool));
    expect(p1.reserveY - p0.reserveY).toBe(amount - tax);
    /* paid out + unused gas */
    const paid = p0.reserveX - p1.reserveX;
    near(received(r.transactions, u.address), paid + toNano('0.6'), paid / 100n + toNano('0.03'));
    await f.checkSupply();
  });
  test('refused sell (slippage): the seller gets back 100 % of the DTR, no tax', async () => {
    const before = await f.tokens(u.address);
    const t0 = (await f.tax()).taxBalance;
    const r = await f.sell(u, before / 3n, { minOut: toNano('100000') });
    expect(await f.tokens(u.address)).toBe(before);
    const t = await f.tax();
    expect(t.taxBalance).toBe(t0);
    expect(t.pendingSells).toBe(false);
    near(received(r.transactions, u.address), toNano('0.6'), toNano('0.05'));
    await f.checkSupply();
  });
  test('sells the pool cannot refund safely are refused at the door: DTR and GRAM come back', async () => {
    const before = await f.tokens(u.address);
    const amount = before / 3n;
    const me = { destination: u.address }, cell = beginCell().storeUint(1, 32).endCell();
    const next = { pool: f.pool, minimalAmountOut: 0n, deadline: 0, next: null };
    const cases = [
      { forwardTon: toNano('0.099') },
      { payload: D.customSwapPayload({ swap: { next }, fulfill: me, reject: me, excessesTo: u.address }) },
      { payload: D.customSwapPayload({ fulfill: { ...me, payload: cell }, reject: me, excessesTo: u.address }) },
      { payload: D.customSwapPayload({ fulfill: me, reject: { ...me, payload: cell }, excessesTo: u.address }) },
      { payload: D.customSwapPayload({ fulfill: { ...me, extraGas: toNano('0.3') }, reject: me, excessesTo: u.address }) },
      { payload: D.jettonDepositPayload({ gram: toNano('10'), tokens: amount, to: u.address }) },
      { payload: cell },
      { payload: cell, forwardTon: 1n }
    ];
    for (const c of cases) {
      const b = await f.balance(u.address);
      await f.sell(u, amount, c);
      expect(await f.tokens(u.address)).toBe(before);
      near(await f.balance(u.address), b, toNano('0.02'));
    }
    await f.checkSupply();
  });
  test('no sell can leave its guard behind (it would fill the storage and stop every sell)', async () => {
    const other = (wc) => new Address(wc, Buffer.alloc(32, 7));
    const me = { destination: u.address };
    const base = (tail, deadline = 0) => { const b = beginCell().storeUint(0xc442500f, 32).storeCoins(0).storeUint(deadline, 40).storeMaybeRef(null); tail(b); return b.endCell(); };
    const plain = D.customSwapPayload({ fulfill: me, reject: me, excessesTo: u.address });
    const withSwap = (cell) => beginCell().storeBits(plain.bits).storeRef(cell).storeRef(plain.refs[1]).endCell();
    const cases = {
      noTail: withSwap(base(() => {})), oneBit: withSwap(base((b) => b.storeBit(0))), cut: withSwap(base((b) => b.storeUint(3, 2))),
      longTail: withSwap(base((b) => b.storeUint(0, 90))), partner: withSwap(base((b) => { b.storeBit(1).storeAddress(f.users[1].address).storeUint(5, 5).storeBit(0); })),
      late: withSwap(base((b) => b.storeUint(0, 2), 5)),
      wrap: D.customSwapPayload({ fulfill: { ...me, wrapPayload: true }, reject: { ...me, wrapPayload: true }, excessesTo: u.address }),
      nobody: D.customSwapPayload({ fulfill: {}, reject: {}, excessesTo: null }),
      toPool: D.customSwapPayload({ fulfill: { destination: f.pool }, reject: { destination: f.pool }, excessesTo: f.pool }),
      excessMc: D.customSwapPayload({ fulfill: me, reject: me, excessesTo: other(-1) }), excessWc: D.customSwapPayload({ fulfill: me, reject: me, excessesTo: other(5) })
    };
    for (const wc of [-1, 5]) for (const k of ['fulfill', 'reject']) cases[k + wc] = D.customSwapPayload({ fulfill: me, reject: me, excessesTo: u.address, [k]: { destination: other(wc) } });
    for (const [name, payload] of Object.entries(cases)) for (const amount of [0n, 1n, 7n, 10n ** 10n]) {
      const b = await f.tokens(u.address);
      await f.sell(u, amount, { payload });
      expect([name, amount, (await f.tax()).pendingSells]).toEqual([name, amount, false]);
      if (/-1|5/.test(name) && !name.startsWith('excess')) expect(await f.tokens(u.address)).toBe(b);
    }
    await f.checkSupply();
  });
  test('DTR paid out to the pool itself become rewards, never lost in a dead wallet', async () => {
    const r0 = await f.tokens(f.info.rewards);
    await f.buy(u, toNano('1'), { to: f.pool });
    const r1 = await f.tokens(f.info.rewards);
    expect(r1).toBeGreaterThan(r0);
    await f.sell(u, 10n ** 10n, { payload: D.customSwapPayload({ swap: { minimalAmountOut: toNano('100000') }, fulfill: { destination: u.address }, reject: { destination: f.pool }, excessesTo: u.address }) });
    expect(await f.tokens(f.info.rewards)).toBe(r1 + 10n ** 10n);
    await f.checkSupply();
  });
  test('a very late refusal is still paid back whole; a guard still open after a day is removed', async () => {
    const before = await f.tokens(u.address), amount = 10n ** 12n;
    const w = await f.walletOf(u.address), pw = await f.poolWallet();
    const sellMsg = () => internal({ from: u.address, to: w, value: toNano('0.6'), body: T.transferBody({ amount, to: f.pool, responseTo: u.address, forwardTon: toNano('0.35'), forwardPayload: D.jettonSwapPayload({ to: u.address, minOut: toNano('100000') }) }) });
    const upToPool = async () => {
      const it = await f.bc.sendMessageIter(sellMsg());
      for await (const tx of it) if (tx.inMessage.info.dest.equals(pw)) return it;
      return null;
    };
    const it = await upToPool();
    expect((await f.tax()).pendingSells).toBe(true);
    f.bc.now += 3600;
    for await (const _ of it) { /* the pool answers one hour later */ }
    expect(await f.tokens(u.address)).toBe(before);
    expect((await f.tax()).pendingSells).toBe(false);
    /* an answer more than a day late counts as a buy (12 % on the net amount); the guard goes, its tax is kept */
    await upToPool();
    const t0 = (await f.tax()).taxBalance;
    f.bc.now += 86400 + 1;
    await f.sell(u, 10n ** 11n);
    const t1 = await f.tax();
    expect(t1.pendingSells).toBe(false);
    expect(t1.taxBalance - t0).toBe(T.ceilBps(amount, 1800n) + T.ceilBps(amount - T.ceilBps(amount, 1800n), 1200n) + T.ceilBps(10n ** 11n, 1800n));
  });
  test('excessesTo missing: the unused gas goes back to the seller', async () => {
    for (const minOut of [0n, toNano('100000')]) {
      const pw = await f.poolWallet(), b = await f.balance(pw);
      await f.sell(u, 10n ** 12n, { payload: D.customSwapPayload({ swap: { minimalAmountOut: minOut }, fulfill: { destination: u.address }, reject: { destination: u.address }, excessesTo: null }) });
      near(await f.balance(pw), b, toNano('0.001'));
    }
  });
  test('a buy cannot pass itself off as a refund: user query ids never open a guard', async () => {
    const amount = 1000n * 10n ** 9n;
    await f.sell(u, amount, { queryId: 4242n });
    const t0 = (await f.tax()).taxBalance;
    await f.buy(v, toNano('1'), { queryId: 4242n });
    const got = await f.tokens(v.address);
    expect((await f.tax()).taxBalance - t0).toBe(T.ceilBps(got + ((await f.tax()).taxBalance - t0), 1200));
  });
  test('people-to-people transfers are free', async () => {
    const [a, b] = [await f.tokens(u.address), await f.tokens(v.address)];
    await u.send({ to: await f.walletOf(u.address), value: toNano('0.1'), body: T.transferBody({ amount: 1000n, to: v.address, responseTo: u.address }) });
    expect([await f.tokens(u.address), await f.tokens(v.address)]).toEqual([a - 1000n, b + 1000n]);
  });
  test('other venues are refused', async () => {
    const other = Address.parse('0:' + '77'.repeat(32));
    const w = await f.walletOf(u.address);
    for (const op of [0xcbc33949, 0xe3a0d482, 0x40e108d6, 0x25938561, 0xfcf9e58f, 0x6664de2a, 0x37c096df]) {
      for (const inline of [true, false]) {
        const payload = beginCell().storeUint(op, 32).storeUint(0, 64).endCell();
        const body = T.transferBody({ amount: 1000n, to: other, forwardTon: fee, ...(inline ? { inlinePayload: payload } : { forwardPayload: payload }) });
        expect(exitOf((await u.send({ to: w, value: toNano('0.3'), body })).transactions, w)).toBe(T.ERR.altDex);
      }
    }
  });
  test('the team pays the tax too when it sells', async () => {
    await f.buy(f.team, toNano('5'));
    const t0 = (await f.tax()).taxBalance;
    const amount = await f.tokens(f.team.address);
    await f.sell(f.team, amount);
    expect((await f.tax()).taxBalance - t0).toBe(T.ceilBps(amount, 1800));
  });
  test('forged internal transfers, burns and excesses are refused', async () => {
    const pw = await f.poolWallet();
    const x = f.users[2];
    const t0 = await f.tax();
    const init = beginCell().storeUint(T.OP.poolWalletInit, 32).storeRef(beginCell().endCell()).storeRef(beginCell().endCell()).endCell();
    const fake = beginCell().storeUint(T.OP.internalTransfer, 32).storeUint(0, 64).storeCoins(10n ** 18n).storeAddress(x.address).storeAddress(null).storeCoins(0).storeBit(0).endCell();
    const mint = beginCell().storeUint(T.OP.internalTransfer, 32).storeUint(0, 64).storeCoins(10n ** 18n).storeAddress(null).storeAddress(null).storeCoins(0).storeBit(0).endCell();
    const burn = beginCell().storeUint(T.OP.burnNotification, 32).storeUint(0, 64).storeCoins(10n ** 9n).storeAddress(x.address).storeAddress(null).endCell();
    expect(exitOf((await x.send({ to: pw, value: toNano('0.2'), body: fake })).transactions, pw)).toBe(401);
    expect(exitOf((await x.send({ to: pw, value: toNano('0.2'), body: init })).transactions, pw)).toBe(401);
    const uw = await f.walletOf(u.address);
    for (const body of [fake, mint]) expect(exitOf((await x.send({ to: uw, value: toNano('0.2'), body })).transactions, uw)).toBe(401);
    expect(exitOf((await x.send({ to: pw, value: toNano('0.2'), body: mint })).transactions, pw)).toBe(401);
    expect(exitOf((await x.send({ to: f.master, value: toNano('0.2'), body: burn })).transactions, f.master)).toBe(401);
    await x.send({ to: pw, value: toNano('0.2'), body: T.simpleBody(T.OP.excesses, 1n) });
    expect((await f.tax()).taxBalance).toBe(t0.taxBalance);
    await f.checkSupply();
  });
  test('a fake "bounced" message (tried on a DeDust pool on 23/12) credits nothing, and nobody burns what they do not own', async () => {
    const x = f.users[2], xw = await f.walletOf(x.address), uw = await f.walletOf(u.address), pw = await f.poolWallet();
    const have = await Promise.all([x.address, u.address].map((o) => f.tokens(o))), tax = (await f.tax()).taxBalance, supply = await f.supply();
    for (const op of [T.OP.internalTransfer, T.OP.burnNotification]) for (const to of [xw, uw, pw, f.master]) {
      const fake = beginCell().storeUint(0xffffffff, 32).storeUint(op, 32).storeUint(0, 64).storeCoins(10n ** 16n).storeAddress(f.pool).endCell();
      expect(exitOf((await x.send({ to, value: toNano('0.2'), body: fake })).transactions, to)).not.toBe(0);
    }
    expect(exitOf((await x.send({ to: xw, value: toNano('1'), body: T.burnBody({ amount: supply, responseTo: x.address }) })).transactions, xw)).not.toBe(0);
    expect(await Promise.all([x.address, u.address].map((o) => f.tokens(o)))).toEqual(have);
    expect([(await f.tax()).taxBalance, await f.supply()]).toEqual([tax, supply]);
    await f.checkSupply();
  });
  test('a holder can burn', async () => {
    const s = await f.supply();
    await v.send({ to: await f.walletOf(v.address), value: toNano('0.1'), body: T.burnBody({ amount: 500n, responseTo: v.address }) });
    expect(await f.supply()).toBe(s - 500n);
    await f.checkSupply();
  });
});
