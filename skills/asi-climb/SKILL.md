---
name: asi-climb
description: "Run objective, metric-driven hill-climbing optimization and bold architectural refactoring for any measurable engineering task (performance, reliability, test quality, search/ML ranking, compiler/runtime tuning). Audits and calibrates metrics before climbing, enforces a hard correctness oracle, breaks out of local optima or wrong-direction cache spirals via git-backed rewrites, and renders SVG/HTML climb curves. Do NOT use for one-off trivial edits, subjective style changes without measurable criteria, or tasks without a verifiable correctness check."
---

# ASI Climb — Metric-Driven Engineering & Bold Refactoring

Iterative hill-climbing protocol for measurable engineering work. It prevents Goodhart's Law (optimizing a broken proxy), symptom-patching spirals (piling caches on a broken core), and silent regressions by pairing an **independent correctness oracle** with **git-backed bold refactoring**.

## 1. Metric Audit & Sign-Off (Before Touching Code)

Never accept a proposed metric blindly—initial targets are often noisy proxies or easily gamed. Before editing code, inspect the real bottleneck and design a **Scoring Contract** (see [references/rubric-design.md](references/rubric-design.md)):

1. **Hard Correctness Oracle (Gate 0)**: Define an automated, ground-truth check (functional tests, differential output comparison against a reference, invariants, negative probes). **Any failure scores `0` and is immediately discarded**—speed or metric gains never trade off correctness.
2. **Primary Metric + Guardrails**: Choose an unbounded or composite metric aligned with the real goal (real wall-clock latency/throughput, P95, memory, pass depth, objective quality score) plus explicit penalties for gaming or false positives. Keep distinct error classes separate—never lump unrelated failures into one generic bucket.
3. **Scope** — Use the user's existing authorization. State the baseline, workload, allowed edits and stop rule. Ask only when a missing decision affects correctness or authorization. If the user limits the work to review or local checks, keep live runs disabled and mark them unverified.

## 2. Baseline and isolation

Inspect the working tree and record the starting revision. Preserve unrelated changes. Use a separate worktree for risky experiments, and keep the ledger outside any directory you might revert. Never overwrite existing tags, discard an entire shared working tree, or publish without authorization.

Use a new directory for each workload, model, reasoning setting, metric, or scoring revision. Choose a nonnegative higher-is-better metric. Convert latency to throughput or inverse latency before logging it. Record the raw measurement separately.

```sh
git status --short
git rev-parse HEAD
node skills/asi-climb/scripts/climb-chart.mjs init "$ledger" --metric "$metric"
node skills/asi-climb/scripts/climb-chart.mjs log "$ledger" \
  --run base-0 --label Baseline --score "$score" --status baseline --correctness pass --wall-s "$elapsed"
```

## 3. Iteration

1. Pick one measurable hypothesis. Freeze the oracle, inputs and model settings before editing.
2. Run the agreed correctness checks. On failure log `--status discard --correctness fail`, preserve the evidence, and undo only this experiment's edits. An unavailable check is unverified and cannot count as a pass.
3. Log `--status keep` for a verified improvement beyond noise, or `--status pivot` for a successful change of approach. Log a valid non-improvement as `--status discard --correctness pass`. Keep all attempts visible. Do not relabel old measurements after changing a rubric.
4. Inspect `node skills/asi-climb/scripts/climb-chart.mjs status "$ledger"`. Two consecutive non-improvements are a signal to profile the main cost and reconsider the hypothesis. Use the [pivot playbook](references/pivot-playbook.md) when measurements support a redesign.

## 4. Independent verification

Freeze the final candidate. Set `candidate` to an immutable build identifier covering the binary and relevant skill files. Set `protocol` to an identifier covering the metric version, model, reasoning effort, context, target set, input seed and runtime settings. Keep a manifest with the raw observations for each run.

Run three independent measurements on that candidate. After **each** measurement log the actual result with its own run ID and evidence path.

```sh
node skills/asi-climb/scripts/climb-chart.mjs log "$ledger" \
  --run "$run_id" --status verify --candidate "$candidate" --protocol "$protocol" \
  --correctness "$verdict" --score "$score" --wall-s "$elapsed" --note "$evidence"
node skills/asi-climb/scripts/climb-chart.mjs status "$ledger"
```

The last three entries must be passing verifications with unique IDs and matching candidate, protocol and revision. A failure or edit restarts the sequence. The checker uses the unrounded population CV and range divided by the mean, with limits of 10% and 18%. A zero mean cannot qualify. Verification samples do not move the best score or count toward a plateau.

## 5. Handoff

The chart checks the ledger mathematically. The benchmark must verify actual completion and delivery separately. When scoring autoSkill, keep the five-target ASI and the 12-task ASI v2 results separate. Apply the [QA evidence checklist](references/rubric-design.md) and require the benchmark's own gates before claiming stability.

For autoSkill ASI, use a trusted Blood binary for `autoskill asi-check round` or `autoskill asi-check v2` with the complete JSON on stdin. Require a successful exit and an explicit positive verdict. For the five-target benchmark also require the session commit that rechecks the underlying evidence. Log rejected or unavailable checks as failures. Exclude legacy rows and manually entered totals from verification.

Report the baseline, final values, scope of verification, failed attempts and remaining limitations. Include `curve.svg`, `dashboard.html` and the underlying ledger. Supply a confidence interval only with a stated sampling method and unit.

## Bundled Assets

- [references/rubric-design.md](references/rubric-design.md) — Designing ungameable metrics and ground-truth oracles by domain.
- [references/pivot-playbook.md](references/pivot-playbook.md) — First-principles diagnosis and breaking cache/local-optimum traps.
- [scripts/climb-chart.mjs](scripts/climb-chart.mjs) — Zero-dependency ledger, plateau detector, stability checker, and SVG + HTML climb chart generator.
