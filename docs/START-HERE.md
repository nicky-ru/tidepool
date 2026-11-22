# Start here

Prepared 2026-11-16, Asia/Ulaanbaatar. Scope: Reactive402 v0.1. This bundle consolidates the user's decisions; earlier pasted proposals are not additional requirements.

For the v0.2 local migration sprint, start with the [pooled treasury builder handoff](v0.2/README.md).

## Read order

1. Root `AGENTS.md`.
2. `PLAN.md`, `DECISIONS.md`, `ACCEPTANCE.md`.
3. `ARCHITECTURE.md` and `WORKFLOW.md`.
4. The session spec you are implementing.
5. `STATUS.md` and existing handoffs before continuing previous work.

## Definitions of done

- **Bootstrap complete:** reproducible toolchain and real verification commands; no product implementation claimed.
- **Cloud implementation complete:** integrated code passes deterministic local gates, known gaps are documented, source/history exports verified.
- **Validated v0.1:** every required live and local item in `ACCEPTANCE.md` has evidence. Cloud work alone cannot earn this label.
- **Submission ready:** validated v0.1 plus public deployment/repository and the user's final presentation/submission steps.

## Do not reinterpret these decisions

Sweep only; fixed lot; largest eligible free source balance first; ascending chain-ID ties; one in-flight match; irrevocable commit; manual recovery; pre-funded initialization; acceptance independent of sweeping; operator-paid gas; local live verification; later Vercel publication.

The optional recommendations in the original evaluation were superseded by these choices. In particular, do not implement round-robin scheduling, empty-only onboarding, or Refill.
