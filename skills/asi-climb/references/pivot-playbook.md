# Bold Pivot Playbook — Breaking Local Optima

Use this playbook whenever `climb-chart.mjs status` flags `plateau_streak >= 2`, or when an optimization is drifting into brittle workarounds.

## 1. Recognizing a Wrong-Direction Spiral

Stop incremental patching immediately if you see any of these symptoms:
- **Cache stacking**: Adding a second cache, TTL hack, or memo map to hide an O(N²) algorithm, N+1 query, or redundant serialization—especially if cache invalidation rules are growing complex.
- **Diminishing returns**: Two consecutive rounds gain `< 3%` or get discarded while code complexity rises.
- **Proxy divergence**: Micro-benchmark looks fast, but end-to-end workload barely moves or edge cases start failing.
- **Abstraction tax**: Most CPU/wall time is spent converting data between layers rather than doing real work.

## 2. First-Principles Diagnosis (Before Rewriting)

1. **Measure where time/failure actually goes**: Run a profiler, flamegraph, query plan, or per-stage timer on the real workload. Never guess the hotspot.
2. **Trace one request end-to-end**: Count allocations, copies, syscalls, locks, disk syncs, and network/process hops.
3. **Ask the deletion question**: *If we deleted all caches and band-aids and wrote the simplest algorithm for the true data access pattern, what would it look like?*

## 3. Git-Backed Bold Refactoring Protocol

Because Git makes every experiment reversible in one command, treat architectural rewrites as low-risk hypotheses:

```sh
git tag -f climb-best                         # pin best known good commit
git checkout -b climb/pivot-<topic>           # isolate bold rewrite (optional)
# ... delete bad layers, rewrite core data structure / algorithm / I/O boundary ...
```

1. **Simplify first, optimize second**: Remove stale caches and redundant layers before adding new machinery—simpler data flow often beats complex caching in both speed and correctness.
2. **Preserve or improve behavior**: Run the full Gate 0 correctness oracle (including edge cases and concurrency/mutation tests). If correctness regresses, fix the design or abort—never paper over a broken rewrite with another special case.
3. **Compare apples-to-apples**: Benchmark the rewritten branch against `climb-best` on the exact same workload.
   - If strictly better (or equal score with dramatically cleaner code): merge/keep and log `--status pivot`.
   - If worse: `git reset --hard climb-best`, log `--status discard` with the measured numbers and why the hypothesis failed, then pick a different structural lever.

## 4. High-Leverage Structural Levers

- **Algorithmic**: O(N²) → O(N log N) or O(N); linear scan → index/prefix/hash lookup; byte pre-filter before regex/parser.
- **I/O & Batching**: N+1 queries/writes → single transaction/batch; chatty IPC → pipelined or in-process execution; streaming instead of buffering whole payloads.
- **Data Layout**: Eliminate redundant parse → serialize → re-parse cycles; reuse pre-sized buffers; replace string-keyed maps on hot paths with compact structs/indices.
- **Concurrency**: Shrink lock scope; replace coarse mutexes with lock-free reads, sharded state, or bounded worker pools.
