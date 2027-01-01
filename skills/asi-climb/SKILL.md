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
3. **One-Time Delegation**: Present the Scoring Contract, baseline command, and refactoring scope to the user **once**. After approval, execute autonomously without asking permission for individual edits or rewrites.

## 2. Git Safety Net & Baseline

```sh
git status --short                              # start clean
git tag -f climb-baseline                       # instant lossless rollback anchor
node skills/asi-climb/scripts/climb-chart.mjs init <climb-dir>
```

Measure the unmodified codebase on fixed inputs and log `run-0` as `baseline`:

```sh
node skills/asi-climb/scripts/climb-chart.mjs log <climb-dir> \
  --run base-0 --label "Baseline" --score <N> --status baseline --correctness pass --wall-s <sec>
```

## 3. Hill-Climbing Loop

For each iteration, commit to **one clear hypothesis** and execute:

1. **Hypothesize & Edit**: Modify any code, algorithm, data structure, or boundary freely—no artificial line-count or module restrictions. Functionality must remain **equivalent or strictly better**, never worse.
2. **Verify Gate 0 (Correctness First)**: Run the full correctness oracle and existing test suite. If anything fails, **discard immediately** (`git checkout -- .` or `git reset --hard`) and log `--status discard --correctness fail`.
3. **Score & Decide**:
   - **Keep**: `correctness == pass` AND (`score > best`, or `score == best` with strictly simpler code). Commit with a concise hypothesis message and log `--status keep`.
   - **Discard**: `score <= best` (or within noise). Revert the working tree to the last kept commit and log `--status discard` with the lesson learned so dead ends are never retried.
4. **Update Chart**: `climb-chart.mjs log` automatically regenerates `<climb-dir>/curve.svg` and `<climb-dir>/dashboard.html`.

## 4. Breaking Local Optima — Bold Pivot Protocol

Incremental tuning often traps agents in a wrong direction (e.g., stacking caches/memoization on an inefficient core until stale data breaks correctness). Check plateau status after every round:

```sh
node skills/asi-climb/scripts/climb-chart.mjs status <climb-dir>
```

**Trigger a Bold Pivot** immediately when ANY condition holds (see [references/pivot-playbook.md](references/pivot-playbook.md)):
- `plateau_streak >= 2` (two consecutive non-improving rounds),
- The next idea is another cache, memo layer, or workaround on top of an already-patched path, or
- Profiling shows the dominant cost sits outside the component currently being tweaked.

**How to Pivot**:
1. Checkpoint current best (`git tag -f climb-best`).
2. Step back to **first principles**: profile end-to-end, question the data layout, algorithm, I/O pattern, concurrency model, or abstraction boundary.
3. **Delete dead layers and rewrite cleanly**—because Git guarantees instant rollback, test structural rewrites boldly instead of timidly patching symptoms.
4. Judge the rewrite strictly by the same Gate 0 oracle + metric. Log kept rewrites with `--status pivot`.

## 5. Stability Gate & Handoff

Do not declare victory on a single lucky spike:
- Run **3 independent verification runs** with unique `--run` IDs on the final candidate.
- Require `correctness == pass` on all 3 runs, `CV <= 10%`, and `spread <= 18%` (checked automatically by `climb-chart.mjs status`).
- Deliver: final diff/commits, before → after metric delta, stability summary, and the rendered `curve.svg` / `dashboard.html`.

## Bundled Assets

- [references/rubric-design.md](references/rubric-design.md) — Designing ungameable metrics and ground-truth oracles by domain.
- [references/pivot-playbook.md](references/pivot-playbook.md) — First-principles diagnosis and breaking cache/local-optimum traps.
- [scripts/climb-chart.mjs](scripts/climb-chart.mjs) — Zero-dependency ledger, plateau detector, stability checker, and SVG + HTML climb chart generator.
