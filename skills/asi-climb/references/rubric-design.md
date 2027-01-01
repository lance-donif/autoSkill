# Scoring Rubric & Oracle Design Guide

When a user says "make X faster" or "improve Y quality", the stated target is often a proxy. Audit and harden the metric before Round 1.

## 1. Three-Question Metric Audit

| Question | Red Flag (Fix Before Climbing) | Corrected Design |
|---|---|---|
| **Can it be gamed by returning wrong/stale results?** | Latency-only benchmark with no output verification; cache hits mask stale reads. | Gate every run with a **differential correctness oracle** comparing outputs bit-for-bit (or invariant-by-invariant) against uncached ground truth, including mutation-then-read sequences. |
| **Does it collapse unrelated issues into one bucket?** | Single generic error counter or cosmetic lint counted as real bugs. | Separate domain-specific error classes; penalize false positives / cosmetic pedantry explicitly. |
| **Is it bounded or noisy?** | 100% ceiling hides further gains; single-run wall clock fluctuates ±20%. | Use unbounded or composite indices with fixed inputs, warm/cold split, P50/P95, and 3-run stability (`CV <= 10%`, `spread <= 18%`). |

## 2. Domain Templates

### Performance / Latency / Throughput
- **Gate 0 (Correctness)**: Full unit + integration tests + differential output check against the baseline binary on realistic workloads (including cache-invalidation / write-after-read scenarios).
- **Primary Score**: Throughput (`ops/s`) or inverse P95 latency (`1000 / p95_ms`), measured end-to-end on real data sizes (not toy micro-loops).
- **Guardrails**: Peak RSS memory cap, zero stale reads, zero dropped requests, cold-start latency within bound.

### Reliability / Backend / Systems
- **Gate 0**: Zero data loss, zero silent error swallowing, crash-recovery / concurrency invariant tests pass.
- **Primary Score**: Composite of verified end-to-end scenario pass count × complexity weight, minus heavy penalties for flaky retries or leaked resources.

### QA / Agent / Automation Quality
- **Gate 0**: Independent clean-room replay in a fresh session + backend state/DB oracle delta (proves real work happened).
- **Primary Score**: Weighted verified multi-step depth + objective defect recall, minus penalties for false-positive bugs, brittle temporary locators, or secret leaks.

### Search / Ranking / ML / Data Pipelines
- **Gate 0**: Strict train/eval split (never tune on held-out test set), schema invariants, zero NaN/null regressions.
- **Primary Score**: Held-out NDCG / F1 / exact-match accuracy paired with latency budget.

## 3. Anti-Gaming Checklist

- Inputs are fixed and deterministic (or seeded) across baseline and candidate runs.
- Every run gets a unique `run_id`; duplicate runs cannot satisfy the 3-run stability window.
- Never weaken assertions, skip slow tests, or narrow test coverage to make numbers rise.
- If a metric stops correlating with user-visible quality mid-climb, pause, fix the rubric, re-baseline, and keep climbing.

## QA evidence checklist

- Keep the model in the documented browser workflow. Restrict access to the target internals and the grader's files using an isolated runner. Prompt instructions alone cannot prove isolation.
- Capture the business counters before the task and at handoff, before audit replays create their own writes. Treat unavailable counters as unknown. Registration is not evidence of login.
- For five-target ASI, run each latest finalized recording twice before shutdown. Match project, case, recording and run IDs, terminal status, completed actions and the PNG evidence on disk. A prior model run cannot substitute for an audit.
- Collapse consecutive waits and reject shallow cases. Require two distinct deep cases with screenshots per target, the report triad, and matching Playwright and Selenium exports. Examine business outcomes after a reload or page transition.
- Count false reports from actual product bug claims. Unrelated server errors, inaccessible pages, selector diagnostics and assertion failures alone cannot prove a product defect.
- Compare three consecutive full rounds from the same candidate, driver and model configuration. Report partial failures separately. Bootstrap over targets estimates variation across targets, not run-to-run repeatability.
