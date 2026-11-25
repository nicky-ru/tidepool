# Evidence format

Initialize the acceptance matrix from `docs/ACCEPTANCE.md`. Preserve IDs B01–B08, L01–L19, T01–T10 and P01–P04. A gate is not complete because its script exists.

Suggested `matrix.csv` columns:

```
id,status,software_commit,environment,command_or_scenario,evidence_path,notes
```

Use NOT RUN, PASS, FAIL or BLOCKED. Store short redacted summaries, reports and useful screenshots. Avoid checked-in megabytes of raw logs. A local mock, simulator, public testnet and production-hosted check must have distinct environment labels.

For live matches, store machine-readable JSON with:

- software commit, deployment manifest revision, configuration revision and match ID;
- chain IDs, role addresses, vault/router/coordinator addresses and token metadata;
- gross/net/spread in atomic string values;
- payment, prepare/ack, decision, payout and recovery transaction hashes;
- block numbers/timestamps and observation timestamps with clock assumptions;
- native balance/reserve/debt measurements and fee parameter block context;
- facilitator gas separately from Reactive and router costs;
- outcome and any manual recovery actions.

Redact secrets and credential-bearing URLs. Link explorer URLs generated from the manifest. Do not substitute screenshots for verifiable hashes.

## Live cost reports

- [Tidepool pooled walkthrough, November 25](pooled-testnet-002-costs.md) with [per-transaction costs](pooled-testnet-002-fees.csv).
- [Historical v0.1 first-Sweep costs](first-live-sweep-fees.csv) associated with the [original match](first-live-sweep.md).
