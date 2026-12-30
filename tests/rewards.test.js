'use strict';
const { beginCell, Address } = require('@ton/core');
const { setup, received, exitOf, toNano, T, D } = require('./helpers');
const MAX_BATCH = 120;                       /* the most the keeper pays in one batch */

const near = (a, b, tol) => expect(a > b ? a - b : b - a).toBeLessThanOrEqual(tol);
const fee = toNano('0.05');

describe('tax -> burn 10 %, holders 90 % in GRAM, nothing to the team', () => {
  let f, u;
  beforeAll(async () => { f = await setup(); u = f.users[0]; await f.buy(u, toNano('100')); await f.sell(u, (await f.tokens(u.address)) / 2n); });

  test('flush by anyone: 10 % burned for real, 90 % to the rewards contract', async () => {
    const tax = (await f.tax()).taxBalance;
    const s = await f.supply();
    const r = await f.flush(f.users[3]);
    const burn = tax / 10n;
    expect(await f.supply()).toBe(s - burn);
    expect(await f.tokens(f.info.rewards)).toBe(tax - burn);
    expect((await f.tax()).taxBalance).toBe(0n);
    near(received(r.transactions, f.users[3].address), toNano('0.2'), toNano('0.05'));
    expect(exitOf((await f.flush()).transactions, await f.poolWallet())).toBe(T.ERR.zero);
    await f.checkSupply();
  });
  test('convert: untaxed sale, all the GRAM to the holders\' pot', async () => {
    const all = await f.tokens(f.info.rewards);
    const p0 = await D.poolData(f.prov(f.pool));
    const r = await f.convert(all / 2n);
    const p1 = await D.poolData(f.prov(f.pool));
    expect(p1.reserveY - p0.reserveY).toBe(all / 2n);
    expect((await f.tax()).taxBalance).toBe(0n);
    const d = await f.rewards();
    expect(d.received).toBeGreaterThan(0n);
    near(d.received, p0.reserveX - p1.reserveX, d.received / 100n);
    expect(d.pot).toBe(d.received);
    expect(received(r.transactions, f.team.address)).toBe(0n);
    expect(await f.balance(f.info.rewards)).toBeGreaterThan(d.pot + toNano('0.1'));
    await f.checkSupply();
  });
  test('refused convert (slippage): the DTR come back untaxed', async () => {
    const before = await f.tokens(f.info.rewards);
    const d0 = await f.rewards();
    await f.convert(before / 2n, toNano('100000'));
    expect(await f.tokens(f.info.rewards)).toBe(before);
    expect((await f.rewards()).pot).toBe(d0.pot);
    expect((await f.tax()).taxBalance).toBe(0n);
  });
  test('convert only by keeper or team', async () => {
    expect(exitOf((await f.convert(1000n, 0n, u)).transactions, f.info.rewards)).toBe(401);
  });
  test('pay holders: exact amounts, the locker forwards its part to the team wallet', async () => {
    const d = await f.rewards();
    const a = d.pot / 2n, b = d.pot / 4n;
    const k0 = await f.balance(f.keeper.address);
    const body = await f.payBody({ payouts: [{ to: f.info.locker, amount: a }, { to: u.address, amount: b }] });
    const r = await f.keeper.send({ to: f.info.rewards, value: toNano('0.2'), body });
    const paid = r.transactions.flatMap((x) => [...x.outMessages.values()]).find((m) => m.info.dest?.equals?.(u.address)).body.beginParse();
    expect([paid.loadUint(32), paid.loadStringTail()]).toEqual([0, 'reward from Dictator Reward']);
    expect(received(r.transactions, u.address)).toBe(b);
    near(received(r.transactions, f.team.address), a, toNano('0.01'));
    expect(await f.tokens(f.info.locker)).toBe(T.HALF);
    const d1 = await f.rewards();
    expect(d1.pot).toBe(d.pot - a - b);
    expect(d1.nextBatch).toBe(d.nextBatch + 1);
    near(await f.balance(f.keeper.address), k0, toNano('0.05'));
    expect(await f.balance(f.info.rewards)).toBeGreaterThan(d1.pot + toNano('0.1'));
    /* the same batch again: refused */
    expect(exitOf((await f.keeper.send({ to: f.info.rewards, value: toNano('0.2'), body })).transactions, f.info.rewards)).toBe(T.ERR.batch);
  });
  test('pay holders: limits', async () => {
    const d = await f.rewards();
    const send = async (o, who = f.keeper, value = toNano('0.2')) => exitOf((await who.send({ to: f.info.rewards, value, body: await f.payBody(o) })).transactions, f.info.rewards);
    const one = [{ to: u.address, amount: 1000n }];
    expect(await send({ payouts: one }, u)).toBe(401);
    expect(await send({ payouts: one }, f.team)).toBe(401);
    expect(await send({ payouts: [{ to: u.address, amount: d.pot + 1n }] })).toBe(T.ERR.pot);
    expect(await send({ payouts: one, total: 999n })).toBe(T.ERR.params);
    expect(await send({ payouts: [] })).toBe(T.ERR.zero);
    expect(await send({ payouts: [{ to: new Address(-1, Buffer.alloc(32, 5)), amount: 1000n }] })).toBe(T.ERR.params);
    const many = Array.from({ length: 201 }, (_, i) => ({ to: Address.parse('0:' + (i + 1).toString(16).padStart(64, '0')), amount: 1000n }));
    expect(await send({ payouts: many }, f.keeper, toNano('1'))).toBe(T.ERR.params);
    expect((await f.rewards()).pot).toBe(d.pot);
  });
  test('200 holders in one message; with too little gas the batch fails as a whole', async () => {
    const d = await f.rewards();
    const payouts = Array.from({ length: 200 }, (_, i) => ({ to: Address.parse('0:' + (i + 1).toString(16).padStart(64, '0')), amount: d.pot / 1000n }));
    const body = await f.payBody({ payouts });
    await f.keeper.send({ to: f.info.rewards, value: toNano('0.03'), body });
    expect((await f.rewards()).pot).toBe(d.pot);
    const r = await f.keeper.send({ to: f.info.rewards, value: toNano('1'), body });
    const d1 = await f.rewards();
    expect(d1.pot).toBe(d.pot - 200n * (d.pot / 1000n));
    expect(received(r.transactions, payouts[7].to)).toBe(payouts[7].amount);
    console.log('200 payouts: keeper cost', Number(toNano('1') - received(r.transactions, f.keeper.address)) / 1e9, 'GRAM');
  });
  test('post-quantum: the keeper wallet alone cannot pay; a used, foreign or altered signature is refused', async () => {
    const d = await f.rewards();
    const seq = (await T.pqKeys(f.prov(f.info.rewards))).keeperSeq;
    expect(seq).toBeGreaterThan(0);
    const good = await f.payBody({ payouts: [{ to: u.address, amount: 1000n }] });
    const [order, sig] = good.refs;
    const send = async (body) => exitOf((await f.keeper.send({ to: f.info.rewards, value: toNano('0.3'), body })).transactions, f.info.rewards);
    const wrap = (o, s) => beginCell().storeUint(T.OP.payHolders, 32).storeUint(0, 64).storeRef(o).storeRef(s).endCell();
    const other = (await f.payBody({ payouts: [{ to: u.address, amount: 2000n }], chain: T.PQ.newChain() }));
    const bad = [
      wrap(other.refs[0], sig),                                                            /* order changed */
      other,                                                                               /* another key chain */
      await f.payBody({ payouts: [{ to: u.address, amount: 1000n }], seq: seq - 1 }),      /* used key */
      await f.payBody({ payouts: [{ to: u.address, amount: 1000n }], rewards: f.pool }),   /* signed for another contract */
      await f.payBody({ payouts: [{ to: u.address, amount: 1000n }], network: T.PQ.NETWORK.testnet })
    ];
    /* one flipped bit anywhere in the signature */
    for (const at of [0, 300, 767]) {
      const s = sig.beginParse(), bits = s.loadBits(sig.bits.length), b = beginCell();
      for (let i = 0; i < bits.length; i++) b.storeBit(i === at ? !bits.at(i) : bits.at(i));
      bad.push(wrap(order, b.storeRef(sig.refs[0]).endCell()));
    }
    for (const body of bad) expect(await send(body)).toBe(T.ERR.pqSignature);
    expect((await f.rewards()).pot).toBe(d.pot);
    const r = await f.keeper.send({ to: f.info.rewards, value: toNano('0.3'), body: good });
    expect(exitOf(r.transactions, f.info.rewards)).toBe(0);
    const tx = r.transactions.find((t) => t.inMessage?.info.dest?.equals?.(f.info.rewards));
    console.log('one payout with the post-quantum check: gas', String(tx.description.computePhase.gasUsed), 'cost', Number(tx.totalFees.coins) / 1e9);
    expect((await f.rewards()).pot).toBe(d.pot - 1000n);
  });
  test('200 new holders in one message, with the post-quantum check', async () => {
    const d = await f.rewards();
    const payouts = Array.from({ length: 200 }, (_, i) => ({ to: Address.parse('0:' + (i + 1).toString(16).padStart(64, 'b')), amount: 1000n }));
    payouts.forEach((p, i) => { p.to = new Address(0, Buffer.from(require('crypto').createHash('sha256').update('h' + i).digest())); });
    const r = await f.keeper.send({ to: f.info.rewards, value: toNano('1'), body: await f.payBody({ payouts }) });
    expect((await f.rewards()).pot).toBe(d.pot - 200000n);
    const tx = r.transactions.find((t) => t.inMessage?.info.dest?.equals?.(f.info.rewards));
    expect(Number(tx.description.computePhase.gasUsed)).toBeLessThan(900000);
    console.log('200 payouts: gas', String(tx.description.computePhase.gasUsed), 'keeper cost', Number(toNano('1') - received(r.transactions, f.keeper.address)) / 1e9);
  });
  test('the biggest batch of the keeper fits even with addresses chosen to make the list as deep as possible', async () => {
    const hash = (x) => BigInt('0x' + require('crypto').createHash('sha256').update(x).digest('hex')).toString(2).padStart(256, '0');
    const spine = { ones: () => '1', zeros: () => '0', mixed: (j) => String(j % 2) };
    for (const [name, bit] of Object.entries(spine)) {
      const payouts = Array.from({ length: MAX_BATCH }, (_, i) => {
        const same = Array.from({ length: i }, (_, j) => bit(j)).join(''), bits = (same + (bit(i) === '1' ? '0' : '1') + hash(name + i)).slice(0, 256);
        return { to: new Address(0, Buffer.from(BigInt('0b' + bits).toString(16).padStart(64, '0'), 'hex')), amount: 1000n };
      });
      const pot = (await f.rewards()).pot;
      const r = await f.keeper.send({ to: f.info.rewards, value: toNano('1'), body: await f.payBody({ payouts }) });
      const gas = Number(r.transactions.find((t) => t.inMessage?.info.dest?.equals?.(f.info.rewards)).description.computePhase.gasUsed);
      expect((await f.rewards()).pot).toBe(pot - 1000n * BigInt(MAX_BATCH));
      expect(gas).toBeLessThan(850000);
      console.log(`${MAX_BATCH} chosen addresses, ${name}: gas`, gas);
    }
  });
  test('the team replaces the keeper (wallet + post-quantum key), then renounces: nobody can any more', async () => {
    const x = f.users[2], xPq = T.PQ.newChain();
    const send = async (who, body) => exitOf((await who.send({ to: f.info.rewards, value: toNano('0.3'), body })).transactions, f.info.rewards);
    const set = () => f.keeperBody({ keeper: x.address, keeperPq: xPq });
    expect(await send(x, await set())).toBe(401);
    expect(await send(f.team, await f.keeperBody({ keeper: x.address, keeperPq: xPq, chain: f.params.keeperPq }))).toBe(T.ERR.pqSignature);
    expect(await send(f.team, await f.keeperBody({ keeper: x.address, keeperPq: f.params.keeperPq }))).toBe(T.ERR.params);   /* same chain again */
    const body = await set();
    expect(await send(f.team, body)).toBe(0);
    expect((await f.rewards()).keeper.equals(x.address)).toBe(true);
    expect(await send(f.team, body)).toBe(T.ERR.pqSignature);                               /* no replay */
    expect(await send(x, await f.payBody({ payouts: [{ to: u.address, amount: 1000n }] }))).toBe(T.ERR.pqSignature);  /* old key */
    expect(await send(x, await f.payBody({ payouts: [{ to: u.address, amount: 1000n }], chain: xPq }))).toBe(0);
    expect(await send(f.team, await f.keeperBody({ keeper: null }))).toBe(0);
    expect((await f.rewards()).team).toBeNull();
    expect(await send(f.team, await set())).toBe(401);
    /* the sales go on, still for the holders only */
    const pot = (await f.rewards()).pot;
    const r = await f.convert((await f.tokens(f.info.rewards)) / 4n, 0n, x);
    expect((await f.rewards()).pot).toBeGreaterThan(pot);
    expect(received(r.transactions, f.team.address)).toBe(0n);
  });
});
