'use strict';
const { Address, Cell, internal, loadStateInit, SendMode } = require('@ton/core');
const { setup, toNano, T, D } = require('./helpers');
const { launchMessage, liquidityMessages } = require('../wrappers/launch');

const toInternal = (m) => internal({
  to: Address.parse(m.address), value: BigInt(m.amount), body: Cell.fromBase64(m.payload), bounce: true,
  init: m.stateInit ? loadStateInit(Cell.fromBase64(m.stateInit).beginParse()) : undefined
});

test('the prepared launch and liquidity transactions, sent by the team wallet, open the market with everything locked', async () => {
  const f = await setup({ launch: false });
  const send = (messages) => f.team.sendMessages(messages.map(toInternal), SendMode.PAY_GAS_SEPARATELY);
  await send([launchMessage(f.params)]);
  const once = await f.balance(f.team.address);
  await send([launchMessage(f.params)]);                                   /* signed twice by mistake: it comes back */
  expect(once - await f.balance(f.team.address)).toBeLessThan(toNano('0.02'));
  f.info = await T.tokenData(f.prov(f.master));
  expect(f.info.launched).toBe(true);
  expect([await f.tokens(f.team.address), await f.tokens(f.info.locker)]).toEqual([T.HALF, T.HALF]);

  const pool = () => D.poolData(f.prov(f.pool));
  const args = async (gram) => ({ gram, team: f.team.address, teamWallet: await f.walletOf(f.team.address), pool: f.pool, reserves: await pool(), balance: await f.balance(f.team.address), tokens: await f.tokens(f.team.address) });
  const gram = toNano('1000'), before = await f.balance(f.team.address);
  expect(() => liquidityMessages({ gram, team: f.team.address, teamWallet: f.team.address, pool: f.pool, reserves: { reserveX: 0n, reserveY: 0n }, balance: gram + toNano('1'), tokens: T.HALF })).toThrow('both legs');
  await send(liquidityMessages(await args(gram)));
  const p = await pool();
  expect([p.reserveX, p.reserveY]).toEqual([gram, T.HALF]);
  expect(await f.tokens(f.team.address)).toBe(0n);
  expect((await f.tax()).taxBalance).toBe(0n);
  expect(before - await f.balance(f.team.address)).toBeLessThan(gram + toNano('0.5'));

  /* a second deposit by mistake cannot be prepared */
  await expect(args(gram).then(liquidityMessages)).rejects.toThrow('already has liquidity');
  await f.buy(f.users[0], toNano('10'));
  await f.sell(f.users[0], (await f.tokens(f.users[0].address)) / 2n);
  await f.checkSupply();
});
