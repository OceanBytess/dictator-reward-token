'use strict';
/* The two transactions of the launch, as TonConnect messages ({ address, amount, payload, stateInit }), ready to be signed by
   a wallet. Nothing here signs or sends. */
const { beginCell, storeStateInit, toNano } = require('@ton/core');
const T = require('./dtr');
const D = require('./dedust');

const b64 = (c) => c.toBoc().toString('base64');
const LEG_FORWARD = toNano('0.35');
const DTR_LEG = toNano('0.7');

/* deploys the token and everything else; anyone may send it, unused GRAM comes back to the sender */
function launchMessage(params, { testOnly = false } = {}) {
  const init = T.masterInit(params);
  return {
    address: T.masterAddress(params).toString({ testOnly }),         /* bounceable: a second launch by mistake comes back */
    amount: toNano('1.5').toString(),
    stateInit: b64(beginCell().store(storeStateInit(init)).endCell()),
    payload: b64(T.simpleBody(T.OP.launch))
  };
}

/* first liquidity: `gram` + the team's 50M DTR, 100 % of the LP locked for ever. Both legs MUST go in one transaction, sent
   once: a second GRAM leg would be locked for ever too. The team wallet is the only one the pool accepts. */
function liquidityMessages({ gram, team, teamWallet, pool, reserves, balance, tokens }, { testOnly = false } = {}) {
  if (typeof gram !== 'bigint' || gram <= 0n) throw new Error('GRAM amount missing');
  if (reserves.reserveX !== 0n || reserves.reserveY !== 0n) throw new Error('the pool already has liquidity');
  /* wallets skip a message they cannot pay for and send the other one: both legs must be covered */
  if (typeof balance !== 'bigint' || balance < gram + LEG_FORWARD + DTR_LEG + toNano('0.05')) throw new Error('the team wallet cannot cover both legs');
  if (tokens !== T.HALF) throw new Error('the team wallet must hold exactly the 50M DTR');
  const leg = { gram, tokens: T.HALF, to: team, lock: 10000 };
  return [
    { address: pool.toString({ testOnly }), amount: (gram + LEG_FORWARD).toString(), payload: b64(D.nativeDepositBody(leg)) },
    {
      address: teamWallet.toString({ testOnly }), amount: DTR_LEG.toString(),
      payload: b64(T.transferBody({ amount: T.HALF, to: pool, responseTo: team, forwardTon: LEG_FORWARD, forwardPayload: D.jettonDepositPayload(leg) }))
    }
  ];
}

module.exports = { launchMessage, liquidityMessages };
