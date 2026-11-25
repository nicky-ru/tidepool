# Tidepool public release review

## Public repository

On November 26, 2026, a local Gitleaks 8.24.2 scan of all reachable Git refs covered 18 commits. All ten generic API key findings were public token contract addresses in the network reference, the v0.1 deployment manifest and the predecessor creation evidence. A separate targeted scan examined 416 historical blobs for literal signer credentials, private keys, mnemonic assignments, RPC tokens, credential-bearing URLs and developer home paths. It found no additional matches. A second Gitleaks scan of the prospective public working tree, including the new fee evidence and handoff, reproduced the same ten address findings. The findings give no reason to rewrite this history. The audit covers the local refs available on this date.

The checkout contains real local configuration, signed endpoint records, SQLite databases and Ignition journals outside Git. Keep these on the operator machine. Public evidence should contain transaction hashes, contract addresses, public signer addresses and measured fees. Use the repository-root upload exclusion file for a Vercel CLI upload. Review CI artifact contents before making the repository public, particularly browser traces from wallet flows. Git author metadata will be public. Choose a license before inviting third-party reuse.

Before publication, rerun the redacted history scan after committing release changes and confirm ignored files stayed outside the index.

```sh
git status --short --ignored
git ls-files -- reports .vercel
gitleaks git --redact --log-opts=--all .
```

The history scan will still report the public token address findings. Inspect any new finding by file and line. Rotate a confirmed exposed credential before considering a history rewrite.

## Full hosted testnet

The static build and hosted transaction flow have different dependencies. The checked-in Vercel configuration routes API requests to Express adapters. Those adapters return HTTP 503 without external durable modules. The pooled UI's manifest, RPC reads, endpoint configuration and treasury routes currently run through Vite's development middleware. The worker polls continuously and journals its progress to SQLite. Deploying the current configuration leaves the pooled application without its service layer.

Use Vercel for the Vite frontend and one persistent host for the merchant API, private facilitator, worker and an HTTPS gateway. Serve the pooled gateway under the frontend's same-origin /api/v02 path through an external rewrite. Set the expected public HTTPS origin explicitly when moving the middleware out of Vite. Its local-origin check currently assumes HTTP. Preserve the manifest projection, RPC method and chain allowlists, request limits and payment headers. Keep signatures and keys out of browser build variables. Disable caching of wallet, configuration and settlement responses. Apply rate limits to public RPC and sponsored routes.

Mount persistent storage for the endpoint directory, resource DB, coordination DB and treasury DB. Restore and test a backup before enabling signing. Hand over each nonce journal and stop the corresponding local signer before starting its hosted replacement. Check reserve funding on each network, RPC range and rate limits, restart recovery, pending writes and outstanding sponsor authorizations. Record who owns the persistent host, its backups and its signer configuration.

## Preview acceptance

1. Build from a clean checkout with the pinned Node and pnpm versions. Verify SPA deep links for Treasury, Pools, My liquidity and the operator console.
2. Call the deployment, RPC and treasury routes through HTTPS. Verify the expected release and chain IDs. Test success, stale observations and backend outage states.
3. Use a dedicated testnet merchant to sign acceptance. Verify the 402 challenge, sponsored payment response and merchant vault transfer. Preserve the x402 headers across the gateway.
4. Queue an LP deposit, price the epoch and check credited shares. Set and publish a Sweep policy and trace the base debit, destination payout and fee allocation in the explorers.
5. Restart the backend during a pending operation. Confirm it resumes from durable state and records exactly one outcome. Inspect frontend build artifacts for server secrets.

A backend host, public gateway URL, hosted preview and hosted wallet test are still required. The local run supplies chain evidence for the protocol. [Vercel external rewrites](https://vercel.com/docs/routing/rewrites) · [Function runtimes](https://vercel.com/docs/functions/runtimes)
