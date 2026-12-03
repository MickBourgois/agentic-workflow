# Changelog

## 0.10.0

- Select Codex or Claude Code when opening a delivery. Claude supports the
  native `/start-card` command, terminal runner and backlog loop. Existing Codex
  deliveries and unflagged new terminal launches retain Codex behavior.
- Add separate Claude contexts for implementation, review, rework and shipping.
  Claude reviews verify a read of the frozen diff, the effective model and
  the exact-head receipt. Critical reviews use distinct Sonnet and Opus routes.
- Use Haiku for backlog selection and simple implementation and Sonnet for
  orchestration, standard and complex work, and shipping.

## 0.9.3

- Clarify implement/rework resume instructions: verify valid exact-pair focused
  receipts before executing missing or invalidated checks. Make gate capture
  conditional on a new execution being required, preserving all project gates.
- Document cost inspection from existing raw receipt timestamps, deduplicating
  references and archive copies; verification/reuse is not another test run.
- Exercise non-replay across evidence verification, approval, shipping and archival;
  retain rejection of changed receipts, raw output and a different live HEAD.
  No runtime policy change or measured delivery-time savings is claimed.

## 0.9.2

- Add native `shipping_findings` for confirmed PR blockers before merge, with
  current open-PR identity, clean exact-head provider capture and passing proof.
- Preserve historical PASS, CI, rollout references and approvals without forging
  a failed gate or resetting limits; accept one explicitly authorized cycle at
  the existing limit through the bounded rework decision contract.
- Require new focused proof, full fresh reviews and a newly executed full gate
  after premerge corrections; reverify historical bundles from the archive
  before DONE, including after worktree removal.

## 0.9.1

- Add native, evidence-checked `gate_findings` for confirmed blockers found in
  VALIDATING, preserving exact-head reviews, failed raw proof and rework limits.
- Allow explicit human reconciliation only for an evidenced failed-gate
  NEEDS_HUMAN stop from VALIDATING. Preserve terminal provenance, authorization,
  history, fingerprints, routes and counters; require fresh rework, reviews and
  a new full gate before shipping.
- Expose terminal reasons in checkpoints without presenting old approvals as
  active. Passing evidence verification never accepts a failed gate.

## 0.9.0

- Start an executable Linear card directly with `/start-card`. Explicit
  hardening preserves the card text and closes only blocking gaps.
  Backlog automation keeps its readiness rules.
- Limit new work to one automatic rework and two independent review rounds.
  Existing deliveries keep their recorded limits. Reviews focus on concrete
  consequences of the diff and re-review focuses on the correction.
- Reuse reviewed focused checks for eligible simple and standard work.
  Complex, critical and uncertain work requires a separate gate.
- Schedule focused checks once on the clean commit where possible and apply
  red/green testing when the changed behavior or an explicit requirement calls for it.
- Give PR CI, post-merge deployment checks, and scheduled regressions distinct
  responsibilities.

## 0.8.2 (2026-11-18)

- Add an exact-route direct CLI review runner with delegation disabled, private
  command events and validated card/base/head/slot receipts; failed or incomplete
  dispatch never advances delivery state or silently substitutes a model.
- Capture safe process lifecycle metadata for evidence commands and CLI reviews.
  Cancellation and bounded timeout use the owned child handle, preserving failed
  proof even if a cancelled command exits zero.
- Define safe diagnostics without global process argv or pattern-based kills;
  retain independent review boundaries and existing state/receipt compatibility.

## 0.8.1 (2026-11-17)

- Refuse delivery initialization until the linked Git worktree, branch, owner,
  frozen base and clean contents are verified; recheck before IMPLEMENTING.
- Refuse reinitialization of an existing state/checkpoint instead of resetting it.
- Capture raw command logs and explicit browser/comparison files in private
  hashed bundles, preserving actual Git identity and dirty precommit/red runs.
- New CLI states require clean exact-head focused/gate evidence and verify its
  archive before DONE; preserve existing policies, receipts and counters.
- Keep read-only reviews independent while obtaining durable additional command
  proof through the orchestrator when their sandbox cannot write logs.

## 0.8.0 — 2026-11-16

- Separate evidenced P0-P2 blockers from optional P2-P3 suggestions across review,
  orchestration, rework and PR-thread triage. Approval with suggestions is valid.
- Reject contradictory approvals, P3 blockers, incomplete findings and omission
  of independent blockers from the deduplicated rework handoff.
- Preserve settled scope/design decisions on re-review; newly discovered concrete
  defects still block. Keep two reworks by default and independent critical slots.
- Use six core hardening sections with conditional risk detail; justify mandatory
  additions and keep optional ideas outside acceptance criteria.
- Run relevant lint/types before review. Source CI cancels superseded runs and
  avoids duplicate feature-branch push/PR runs. Consumer final gates are unchanged.
- Keep state format 2 and installer ownership/checksum rules. Existing runtime
  evidence is preserved; unresolved legacy findings require reconciliation.

## 0.7.1 — 2026-11-15

- Retire the `harden-project-cards` Skill and Claude command alias. Use `harden-card`.
- Installer updates back up pristine legacy adapters and preserve modified ones as conflicts.

## 0.7.0 — 2026-11-12

- Run sufficient recorded focused checks before both initial and rework reviews;
  preserve stricter project/card requirements such as a build before commit.
- Mark code reviews as `code_and_focused_checks`. Keep risk classification,
  independent critical review slots and bounded rework unchanged.
- Add `reviews_approved` and VALIDATING between review and delivery approval;
  execute and bind the required project gate only after all code approvals.
  `review_approved` now accepts the final gate from VALIDATING, not REVIEWING.
- Require exact-base/head final gate records even without a project verifier.
  Reverify bindings and compare saved hashes on shipping, reusing valid proof
  without another gate run. Project profile selection remains opt-in/fail-closed.
- Use local state format 2 and preserve legacy format 1 receipts/checkpoints.
  Document evidence recovery and human stops for incomplete legacy deliveries.
- Distribution manifests and SHA-256 hashes are generated by install/update;
  no consumer installation, public release, merge or deployment is part of this preparation.
