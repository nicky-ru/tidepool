# Reactive402 testnet wallet runbook

This historical runbook targets v0.1. For the current pooled release, use the [v0.2 testnet operator runbook](v0.2/testnet-operator.md).

Prepare the wallets and gas for Lasna, Base Sepolia, Ethereum Sepolia, and Unichain Sepolia, then deploy the contracts with Hardhat Ignition. The first Sweep uses Unichain Sepolia as the source and Base Sepolia as the preferred chain.

## Automated wallet and gas setup

From the repository root, export the four HTTPS RPC variables listed in step 2 and use your funded Foundry wallet alias in place of `firstDev` if it differs.

```sh
pnpm --filter @reactive402/contracts setup:testnet --profile v0.1 --funder firstDev
```

This reports the available wallets, balances, and any test USDC still needed. Add `--create-wallets` to create missing encrypted Foundry keystores. On macOS, wallet creation uses Touch ID unless you add `--password-only`. Add `--broadcast` to send native test gas up to the targets in step 3. You can combine both flags. Reruns read on-chain balances and skip transfers to wallets already at their target.

Copy the public address exports from the report. Complete any listed USDC claims manually in Circle’s faucet, then continue at step 5 for the one-time Ignition signer import. Steps 1–4 below also document the manual workflow. [Circle testnet faucet](https://faucet.circle.com/)

## 1. Create the role wallets

Create five disposable wallets with Foundry `cast`. On macOS, `--touch-id` enrolls Touch ID-assisted unlock for the encrypted keystore. On other platforms, omit that flag and use a keystore password. If the aliases already exist, reuse them.

```sh
for role in Operator Merchant Maker Buyer FacilitatorSponsor; do
  cast wallet new --touch-id "$role" || break
done
cast wallet list
```

| Alias                | Purpose                                                |
| -------------------- | ------------------------------------------------------ |
| `Operator`           | Deploys contracts, admits chains, and funds automation |
| `Merchant`           | Creates merchant vaults and configures Sweep           |
| `Maker`              | Creates maker vaults and supplies payout liquidity     |
| `Buyer`              | Signs x402 purchase authorizations                     |
| `FacilitatorSponsor` | Pays the gas for x402 settlements                      |

Use the same address for each role across the testnets. The merchant and maker addresses must be distinct. Keep keystores, passwords, private keys, and credential-bearing RPC URLs local.

Resolve the public addresses in the terminal you’ll use for funding. Set `FUNDER_ACCOUNT` to the alias of your existing testnet gas wallet.

```sh
FUNDER_ACCOUNT=firstDev
FUNDER=$(cast wallet address --account "$FUNDER_ACCOUNT")
OPERATOR=$(cast wallet address --account Operator)
MERCHANT=$(cast wallet address --account Merchant)
MAKER=$(cast wallet address --account Maker)
BUYER=$(cast wallet address --account Buyer)
SPONSOR=$(cast wallet address --account FacilitatorSponsor)
```

## 2. Verify the RPCs and check the funding wallet

Set the four RPC variables locally. Use HTTPS endpoints for Ignition and the local payment services. Check the reported chain IDs, then read the funder’s native balance on each chain.

| Network          | RPC variable           | Chain ID   | Gas    |
| ---------------- | ---------------------- | ---------- | ------ |
| Lasna            | `REACTIVE_RPC`         | `5318007`  | lREACT |
| Base Sepolia     | `BASE_SEPOLIA_RPC`     | `84532`    | ETH    |
| Ethereum Sepolia | `ETHEREUM_SEPOLIA_RPC` | `11155111` | ETH    |
| Unichain Sepolia | `UNICHAIN_RPC`         | `1301`     | ETH    |

```sh
check_chain() {
  actual_chain=$(cast chain-id --rpc-url "${1:?Set the RPC URL first}") || return 1
  if [ "$actual_chain" != "$2" ]; then
    printf 'Expected chain %s, got %s\n' "$2" "$actual_chain" >&2
    return 1
  fi
}

check_chain "$REACTIVE_RPC" 5318007 &&
  cast balance "$FUNDER" --ether --rpc-url "$REACTIVE_RPC"
check_chain "$BASE_SEPOLIA_RPC" 84532 &&
  cast balance "$FUNDER" --ether --rpc-url "$BASE_SEPOLIA_RPC"
check_chain "$ETHEREUM_SEPOLIA_RPC" 11155111 &&
  cast balance "$FUNDER" --ether --rpc-url "$ETHEREUM_SEPOLIA_RPC"
check_chain "$UNICHAIN_RPC" 1301 &&
  cast balance "$FUNDER" --ether --rpc-url "$UNICHAIN_RPC"
```

## 3. Distribute testnet gas

These starting allocations assume empty role wallets. Check existing balances before retrying or topping up, and keep enough on the funding wallet for its own gas. Estimate deployment and callback funding separately before committing those transactions. [Reactive fee funding](https://dev.reactive.network/economy)

| Network          | Operator    | Merchant    | Maker      | FacilitatorSponsor |
| ---------------- | ----------- | ----------- | ---------- | ------------------ |
| Lasna            | 1.50 lREACT | 0.10 lREACT |            |                    |
| Ethereum Sepolia | 0.01 ETH    | 0.005 ETH   | 0.005 ETH  | 0.005 ETH          |
| Base Sepolia     | 0.0012 ETH  | 0.0004 ETH  | 0.0004 ETH | 0.0004 ETH         |
| Unichain Sepolia | 0.0012 ETH  | 0.0004 ETH  | 0.0004 ETH | 0.0004 ETH         |

The sponsor covers settlement gas for the buyer. Run one network’s funding block at a time, confirm successful receipts, and check the printed recipient balances. `ether` in the `cast` commands also expresses lREACT amounts in 18-decimal units on Lasna.

```sh
send_test_gas() {
  check_chain "$1" "$2" &&
    cast send "${3:?Set the recipient address first}" --value "$4" \
      --account "$FUNDER_ACCOUNT" --rpc-url "$1" &&
    cast balance "$3" --ether --rpc-url "$1"
}

# Lasna
send_test_gas "$REACTIVE_RPC" 5318007 "$OPERATOR" 1.50ether &&
  send_test_gas "$REACTIVE_RPC" 5318007 "$MERCHANT" 0.10ether

# Ethereum Sepolia
send_test_gas "$ETHEREUM_SEPOLIA_RPC" 11155111 "$OPERATOR" 0.01ether &&
  send_test_gas "$ETHEREUM_SEPOLIA_RPC" 11155111 "$MERCHANT" 0.005ether &&
  send_test_gas "$ETHEREUM_SEPOLIA_RPC" 11155111 "$MAKER" 0.005ether &&
  send_test_gas "$ETHEREUM_SEPOLIA_RPC" 11155111 "$SPONSOR" 0.005ether

# Base Sepolia
send_test_gas "$BASE_SEPOLIA_RPC" 84532 "$OPERATOR" 0.0012ether &&
  send_test_gas "$BASE_SEPOLIA_RPC" 84532 "$MERCHANT" 0.0004ether &&
  send_test_gas "$BASE_SEPOLIA_RPC" 84532 "$MAKER" 0.0004ether &&
  send_test_gas "$BASE_SEPOLIA_RPC" 84532 "$SPONSOR" 0.0004ether

# Unichain Sepolia
send_test_gas "$UNICHAIN_RPC" 1301 "$OPERATOR" 0.0012ether &&
  send_test_gas "$UNICHAIN_RPC" 1301 "$MERCHANT" 0.0004ether &&
  send_test_gas "$UNICHAIN_RPC" 1301 "$MAKER" 0.0004ether &&
  send_test_gas "$UNICHAIN_RPC" 1301 "$SPONSOR" 0.0004ether
```

For additional lREACT, Reactive’s faucet can credit the Lasna operator directly from Ethereum Sepolia or Base Sepolia. Check Ignition’s deployment estimate and budget separately for the coordinator’s automation reserve after deployment. [Reactive Lasna faucet](https://dev.reactive.network/reactive-mainnet#get-testnet-react) · [Reactive fee funding](https://dev.reactive.network/economy)

## 4. Claim and verify test USDC

Select **USDC**, choose the network for each claim, and enter the role wallet’s public address. Circle lists a 20 USDC claim and a two-hour request interval. [Circle testnet faucet](https://faucet.circle.com/)

| Network          | Recipient                | Amount needed for the first Sweep                 |
| ---------------- | ------------------------ | ------------------------------------------------- |
| Unichain Sepolia | `Merchant` (`$MERCHANT`) | 9.99 USDC to seed the merchant vault              |
| Base Sepolia     | `Maker` (`$MAKER`)       | 9.95 USDC to seed the preferred-chain maker vault |
| Unichain Sepolia | `Buyer` (`$BUYER`)       | 0.01 USDC for the purchase that triggers Sweep    |

Verify each claim using `balanceOf`. The token addresses below match the [network reference](network-reference.json). A successful 20 USDC claim to an empty wallet returns `20000000` atomic units. [Circle’s canonical USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses)

```sh
UNICHAIN_USDC=0x31d0220469e10c4E71834a79b1f276d740d3768F
BASE_SEPOLIA_USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e

cast call "$UNICHAIN_USDC" 'balanceOf(address)(uint256)' "$MERCHANT" \
  --rpc-url "$UNICHAIN_RPC"
cast call "$BASE_SEPOLIA_USDC" 'balanceOf(address)(uint256)' "$MAKER" \
  --rpc-url "$BASE_SEPOLIA_RPC"
cast call "$UNICHAIN_USDC" 'balanceOf(address)(uint256)' "$BUYER" \
  --rpc-url "$UNICHAIN_RPC"
```

Keep the seed USDC in the role wallets until the vaults are created and their addresses are verified. Before testing purchases on Base Sepolia and Ethereum Sepolia, fund `Buyer` with at least 0.01 USDC on each of those chains as well. Record the later purchase and Sweep receipts against the [live acceptance gates](ACCEPTANCE.md).

## 5. Configure the Ignition signer

From the repository root, use the Node version in `.node-version` and run `pnpm install --frozen-lockfile`. In the terminal with the public addresses and HTTPS RPC variables from steps 1 and 2, export them for Hardhat.

```sh
export OPERATOR MERCHANT MAKER
export REACTIVE_RPC BASE_SEPOLIA_RPC ETHEREUM_SEPOLIA_RPC UNICHAIN_RPC
```

Store the private key of the existing funded `Operator` in Hardhat's encrypted keystore once. Enter it at the hidden value prompt for `TESTNET_OPERATOR_PRIVATE_KEY`. The command may also prompt for a password for the Hardhat keystore. The operator, merchant, and maker use their injected browser wallet for dashboard onboarding. [Hardhat encrypted configuration](https://hardhat.org/docs/guides/configuration-variables#managing-secrets-with-the-hardhat-keystore-plugin)

On macOS, this copies the key from the Foundry keystore directly to the clipboard so you can paste into the hidden Hardhat prompt. The last command clears the clipboard. Use a private terminal and keep the key out of command arguments and files.

```sh
cast wallet decrypt-keystore Operator --json | jq -erj '.data.private_key' | pbcopy
pnpm --filter @reactive402/contracts exec hardhat keystore set TESTNET_OPERATOR_PRIVATE_KEY
printf '' | pbcopy
```

## 6. Preflight and deploy a release

Start with the read-only preflight. Use the returned chain and operator balance checks to confirm the four networks and funded signer before broadcasting.

```sh
pnpm --filter @reactive402/contracts deploy:testnet --profile v0.1 --release testnet-001
```

When preflight passes, run the same command with `--broadcast`. Ignition deploys the coordinator on Lasna first and uses its address to deploy the three routers. Review the estimated gas and operator balance reported before each new deployment.

```sh
pnpm --filter @reactive402/contracts deploy:testnet --profile v0.1 --release testnet-001 --broadcast
```

Keep the journals under `packages/contracts/ignition/deployments/testnet-001-<chainId>/`. Reuse the release ID with the same inputs and bytecode to resume a partial deployment. Use a fresh release ID for changed contract code or constructor inputs. [Ignition deployment resumption](https://hardhat.org/ignition/docs/guides/deploy)

If Ignition reports an uncertain submission, check the operator's transactions and follow Ignition's recovery instructions. Use `ignition track-tx` only when Ignition requests it and you have confirmed the transaction hash. Keep the original journal for recovery. [Ignition error handling](https://hardhat.org/ignition/docs/explanations/error-handling)

After all four deployments succeed, find their addresses, transaction hashes, and mined blocks in `packages/contracts/ignition/deployments/testnet-001/contracts.json`. The dashboard and local payment services use this generated public manifest for the first release. Keep the sibling Ignition journals to recover a deployment.

## 7. Open the testnet dashboard

From the repository root, start the web app and open [the testnet dashboard](http://127.0.0.1:5173/testnet). Import the three existing disposable role accounts through your wallet extension's account import screen. Select the expected account in the extension before connecting. Check the wallet's requested chain, destination, and amount on each signing prompt.

```sh
pnpm --filter @reactive402/web dev --host 127.0.0.1 --port 5173
```

The local dashboard uses each chain’s public RPC by default. To use private HTTPS endpoints, copy the root `.env.example` to `.env` if one does not already exist, set any of `REACTIVE_RPC`, `BASE_SEPOLIA_RPC`, `ETHEREUM_SEPOLIA_RPC` and `UNICHAIN_RPC`, then restart Vite. The local server reads those URLs and the injected wallet keeps its own network configuration.

For Lasna transactions the dashboard sends the gas limit, priority fee and max fee with the signing request. Brave also requests fee history for its review screen. Empty Lasna reward rows can leave **Confirm** disabled even when Brave displays the supplied fee. [Brave review logic](https://github.com/brave/brave-core/blob/master/components/brave_wallet_ui/common/hooks/use-pending-transaction.ts#L616)

If Brave leaves **Confirm** disabled, reject the old review, then edit **Reactive Lasna** (chain ID `5318007`) in Brave Wallet's network settings. Set the active RPC URL to `http://127.0.0.1:5173/api/brave-lasna-rpc`. Keep the dashboard server running while using this URL. Refresh the dashboard and retry **Register chain** as Operator. The loopback RPC reports that percentile history is unavailable when the upstream returns empty rows, so Brave uses its latest-block fallback. Brave still signs the transaction and submits the signed bytes through the loopback RPC. [Brave fee fallback](https://github.com/brave/brave-core/blob/master/components/brave_wallet/browser/eth_tx_manager.cc#L1150)

On **Recovery**, inspect the operator wallet gas, contract native balance, fee reserve and provider debt on Lasna and each payment chain. Use **Top up reserve** if automation needs funding. If a provider reports debt, **Pay from wallet** sends a reserve deposit that pays debt first. **Pay from contract balance** spends existing native currency held by the coordinator or router and requires enough balance to cover the debt. Verify the selected target, amount, successful receipt and updated debt before continuing. [Reactive funding and debt mechanics](https://dev.reactive.network/economy)

### Onboard and seed the first Sweep

1. In **Overview**, connect as Merchant and choose **Create vault** on all three networks. Switch to Maker in the wallet and repeat. Both vault addresses should appear even while Lasna shows the route as unregistered.
2. As Merchant, use **Deposit USDC** to put **9.99 USDC** into the Unichain Sepolia vault. As Maker, deposit **9.95 USDC** into the Base Sepolia vault. Confirm both receipts and check the live vault balances.
3. As Operator, use **Register chain** for each of the three chains. After each Lasna receipt, wait for a **ready** state. Confirm that the coordinator estimates for the two seeded vaults match their local balances.
4. As Merchant, open **Configuration**, select Base Sepolia as preferred and enter **10 USDC** for the gross lot and threshold. Accept payments on all three networks for the live acceptance gate and enable Sweep on both secondary chains. Choose **Save policy & require reconciliation**. Once the configured routes return to **ready**, choose **Resume sweep**.

These checkpoints require 13 transactions from an empty registry with existing reserves and funded role wallets. A confirmed registration or configuration transaction can precede the authenticated balance reports. Capture the receipt and readiness evidence separately.

## 8. Start the payment services

Use separate loopback terminals for the merchant API and facilitator. In each, export `TESTNET_RELEASE=testnet-001` and the four HTTPS RPC variables from step 2. Set the same high-entropy `FACILITATOR_API_KEY` in both processes. The facilitator also needs the disposable sponsor key in `SPONSOR_PRIVATE_KEY_1301`, `SPONSOR_PRIVATE_KEY_84532`, and `SPONSOR_PRIVATE_KEY_11155111`. The same funded sponsor account can be used on all three networks. Supply keys through local environment configuration and keep them outside the browser and Git.

```sh
# Facilitator terminal
ALLOW_TESTNET_SERVICE=yes pnpm --filter @reactive402/facilitator dev

# Merchant API terminal
pnpm --filter @reactive402/merchant-api dev
```

The defaults bind the facilitator to port 3002 and the merchant API to port 3001. Keep the SQLite files recorded by the services with the test evidence. They retain pending settlements for recovery. Before signing a purchase, check the unpaid quote at `http://127.0.0.1:3001/report`. After onboarding, the endpoint should return HTTP 402 and advertise the registered, ready, accepted chains.

## 9. Buy the report and verify both payouts

Run the buyer in a terminal with `TESTNET_RELEASE`, the four HTTPS RPC variables and the disposable `BUYER_PRIVATE_KEY` in the environment. Check that the merchant's Unichain vault still holds exactly 9.99 USDC before this purchase.

```sh
ALLOW_TESTNET_PURCHASE=yes PAYMENT_CHAIN_ID=1301 pnpm --filter @reactive402/merchant-api buyer
```

The buyer pins the quoted token, authenticated recipient vault and **10,000 atomic USDC** before signing. Record the printed settlement transaction and verify its successful Unichain receipt transfers 10,000 atomic USDC from Buyer to the Unichain merchant vault. If settlement is uncertain, locate the original transaction before issuing another purchase.

Take the match ID from **Settlement** or **Export & history**. Verify a Lasna `DecisionRecorded` log for that ID with decision `COMMIT` (enum value 1). In the payout receipts, check both the router's `Report` for the same match ID with leg state `PAID` (enum value 5) and the canonical USDC `Transfer`:

| Receipt chain    | From           | To             | Atomic USDC |
| ---------------- | -------------- | -------------- | ----------: |
| Unichain Sepolia | Merchant vault | Maker vault    |  10,000,000 |
| Base Sepolia     | Maker vault    | Merchant vault |   9,950,000 |

Use the explorer or the read-only `cast logs` command to look up token `Transfer(address indexed from,address indexed to,uint256 value)` events for those address pairs, starting at the block just before purchase on each chain. Open the mined transactions to verify the router and transfer logs in the same successful receipt. Record the purchase, commitment and both payout hashes in the [live evidence matrix](evidence/README.md).
