// Dictator Reward: the holders' jetton wallet (TEP-74). Kept as small as possible, because its code travels with every
// transfer and pays the storage: everything about the tax is in pool-wallet.tolk.
// Transfers between people are free. What goes to the official pool is sent to the pool's own DTR wallet, which takes the tax.
// Transfers that would open another venue (DeDust v1/v2, STON.fi v1/v2) outside the official pool are refused.
tolk 1.5

import "@stdlib/gas-payments"
import "common"

const GAS_TRANSFER = 45000                 // send + receive (holder's wallet or pool's wallet), with margin
const GAS_BURN = 25000

type WalletMessage = AskToTransfer | InternalTransferStep | AskToBurn
type WalletBounce = InternalTransferStep | BurnNotificationForMinter

fun WalletStorage.load(): WalletStorage {
    return WalletStorage.fromCell(contract.getData());
}

fun WalletStorage.save(self) {
    contract.setData(self.toCell());
}

fun onBouncedMessage(in: InMessageBounced) {
    in.bouncedBody.skipBouncedPrefix();
    val msg = lazy WalletBounce.fromSlice(in.bouncedBody);
    val (amount, queryId) = match (msg) {
        InternalTransferStep => (msg.jettonAmount, msg.queryId),
        BurnNotificationForMinter => (msg.jettonAmount, msg.queryId),
    };
    var s = WalletStorage.load();
    s.jettonBalance += amount;
    s.save();
    // the GRAM that travelled with the refused message goes back to the owner too
    createMessage({ bounce: BounceMode.NoBounce, value: 0, dest: s.ownerAddress, body: ReturnExcessesBack { queryId: queryId } })
        .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
}

fun onInternalMessage(in: InMessage) {
    val msg = lazy WalletMessage.fromSlice(in.body);
    match (msg) {
        InternalTransferStep => {
            var s = WalletStorage.load();
            val cfg = s.cfg.load();
            if (in.senderAddress != cfg.poolWallet && in.senderAddress != cfg.minter) {
                assert (msg.transferInitiator != null) throw ERR_UNAUTHORIZED;
                assert (in.senderAddress == walletDeploy(msg.transferInitiator!, s.cfg, contract.getCode()).calculateAddress()) throw ERR_UNAUTHORIZED;
            }
            s.jettonBalance += msg.jettonAmount;
            s.save();
            notifyAndReturnExcesses(in.valueCoins, in.originalForwardFee, s.ownerAddress, msg.queryId, msg.jettonAmount,
                msg.transferInitiator, msg.sendExcessesTo, msg.forwardTonAmount, msg.forwardPayload);
        }

        AskToTransfer => {
            assert (msg.transferRecipient.getWorkchain() == BASECHAIN) throw ERR_PARAMS;
            assert (msg.forwardPayload.remainingBitsCount() >= 1) throw ERR_PARAMS;
            var s = WalletStorage.load();
            assert (in.senderAddress == s.ownerAddress) throw ERR_UNAUTHORIZED;
            assert (s.jettonBalance >= msg.jettonAmount) throw ERR_BALANCE;
            // twice the forward fee: the message to the recipient also carries the wallet's code
            assert (in.valueCoins > msg.forwardTonAmount + (msg.forwardTonAmount > 0 ? 2 : 1) * in.originalForwardFee
                + calculateGasFee(BASECHAIN, GAS_TRANSFER) + WALLET_STORAGE) throw ERR_VALUE;
            s.jettonBalance -= msg.jettonAmount;
            s.save();
            val cfg = s.cfg.load();
            val step: InternalTransferStep = {
                queryId: msg.queryId,
                jettonAmount: msg.jettonAmount,
                transferInitiator: s.ownerAddress,
                sendExcessesTo: msg.sendExcessesTo,
                forwardTonAmount: msg.forwardTonAmount,
                forwardPayload: msg.forwardPayload,
            };
            if (msg.transferRecipient == cfg.pool) {
                createMessage({ bounce: BounceMode.Only256BitsOfBody, value: 0, dest: cfg.poolWallet, body: step })
                    .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            } else {
                // without a forward amount the recipient is not notified, so no venue can use the transfer
                assert (msg.forwardTonAmount == 0 || !isAltDexOp(forwardPayloadOp(msg.forwardPayload))) throw ERR_ALT_DEX;
                createMessage({ bounce: BounceMode.Only256BitsOfBody, value: 0, dest: walletDeploy(msg.transferRecipient, s.cfg, contract.getCode()), body: step })
                    .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            }
        }

        AskToBurn => {
            var s = WalletStorage.load();
            assert (in.senderAddress == s.ownerAddress) throw ERR_UNAUTHORIZED;
            assert (msg.jettonAmount > 0) throw ERR_ZERO;
            assert (s.jettonBalance >= msg.jettonAmount) throw ERR_BALANCE;
            assert (in.valueCoins > 2 * in.originalForwardFee + 2 * calculateGasFee(BASECHAIN, GAS_BURN)) throw ERR_VALUE;
            s.jettonBalance -= msg.jettonAmount;
            s.save();
            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                value: 0,
                dest: s.cfg.load().minter,
                body: BurnNotificationForMinter { queryId: msg.queryId, jettonAmount: msg.jettonAmount, burnInitiator: s.ownerAddress, sendExcessesTo: msg.sendExcessesTo }
            }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }

        else => {
            assert (in.body.isEmpty() || in.body.preloadUint(32) == 0xd53276db) throw ERR_UNKNOWN_OP;
        }
    }
}

struct JettonWalletDataReply {
    jettonBalance: coins
    ownerAddress: address
    minterAddress: address
    jettonWalletCode: cell
}

get fun get_wallet_data(): JettonWalletDataReply {
    val s = WalletStorage.load();
    return { jettonBalance: s.jettonBalance, ownerAddress: s.ownerAddress, minterAddress: s.cfg.load().minter, jettonWalletCode: contract.getCode() };
}
