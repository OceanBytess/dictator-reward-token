# Dictator Reward (DTR)

A reward token on TON. Every buy and every sell on the official pool pays a tax, and most of it goes back to the holders in GRAM.

This repository holds the source of the contracts and their tests.

| | |
|---|---|
| Supply | 100,000,000 DTR, minted once |
| Buy tax | 12% |
| Sell tax | 18% |
| Transfers between wallets | no tax |
| Where the tax goes | 90% holders, in GRAM; 10% burned in DTR |
| The locked half | It counts as a holder: its rewards go to the team wallet. The pool earns nothing, so this is always at least half of the rewards, and more while few tokens are in circulation |
| Locked for ever | 50,000,000 DTR in a contract that cannot move them |
| Liquidity | DeDust CPMM v2, 100% of the LP locked for ever |
| Admin | none, from birth |

## Contracts

| File | What it does |
|---|---|
| `contracts/master.tolk` | The jetton master. Mints the whole supply once, then can only burn. No admin, no code upgrade. |
| `contracts/wallet.tolk` | The holders' jetton wallet (TEP-74). |
| `contracts/pool-wallet.tolk` | The DTR wallet of the official pool. Takes the tax, and gives a refused sell back in full. |
| `contracts/rewards.tolk` | Sells the taxed DTR for GRAM and pays the holders. |
| `contracts/locker.tolk` | Holds 50,000,000 DTR with no code to move them. Forwards the GRAM it receives as a holder to the team wallet. |
| `contracts/pq.tolk` | Post-quantum one-time signatures (LM-OTS, RFC 8554). |
| `contracts/common.tolk` | Shared numbers and message layouts. |

## Who can do what

- **Nobody** can mint, change the taxes, change the code, move the locked DTR or unlock the liquidity.
- **The keeper** is a program with its own wallet. It starts the sale of the taxed DTR and signs the list of payouts. Each batch has a number, so none can be paid twice.
- **The team** can replace the keeper, or give up that right for ever. It can also start a sale of the taxed DTR, whose GRAM can only go to the rewards contract.
- Paying the holders and replacing the keeper need a post-quantum signature besides the usual wallet.

**What you have to trust:** the share of each holder is computed off chain by the keeper, from the balances on chain. The contract checks the signature, the batch number and that the total does not exceed the pot. It does not check the single shares: a dishonest or stolen keeper, with both its keys, could pay the pot to the wrong wallets until the team replaces it. It could not touch the liquidity, the locked DTR or anybody's balance. Every payout is public, with the comment "reward from Dictator Reward", so anyone can compare it with the balances.

Transfers that would open a pool on another known exchange (DeDust or STON.fi) are refused.

## Build and test

Node.js 20 or later.

```
npm ci
npm run build
npm test
```

The tests run the token on the real DeDust pool code, inside a local sandbox. No key and no network are needed.

`npm run verify:dedust` compares that pool code with the one on mainnet. It only reads.

## Code hashes

`npm run build` must print these hashes. They are the ones to compare with the contracts on chain.

```
Master     7c9b408098bb6868fcedde50856c79129441e74d691a007da9feffb4afe74f33
Wallet     87b5e83a5abac7c752f5c040a0c6816cd38aebca1e530edf4241df66dae9c23e
PoolWallet cc2c535b80278f44b12bdaea7eff5b14f60a53b1b16d8e764db4d8f096b8da4e
Rewards    fd35a97ae6e32df2d32854bf694dadfd1581f1fcfcb3df3ec76de9fea5394c74
Locker     fedab8b1b2cb7e7354521bc6349f44db70b9ff2c4012d6fc0c528b9690e3f356
```

## Addresses

Jetton master: `EQBEytuq2NKHEhPz8NlQovuLb140dDoqEZMpz5askXbx309P`

Every other address comes from it: `get_reward_token_data` on the master.
