# Qualification contract

The required GitHub check is `playwright`. Run Browser tests on every push and pull request. Keep both results for a release candidate. The PR checkout is GitHub's merge commit. Every job checks its SHA, complete history, tracked cleanliness, and equality of its tree to the PR head tree. A changed base that changes the tree requires a fresh reviewed candidate. Keep the two commit IDs and the tree in the release record.

## Schedule and budgets

Independent work starts together. Numbers are minimums for the original v124 browser collection. New tests in a selected file are automatically included.

| Suite | Coverage | Worker and budget |
| --- | --- | --- |
| Contracts | release provenance, catalog and all local Node files including Goals, EKF, PWA and gate contracts | Linux, 15 min |
| PostgreSQL | release check and tests, 14 SQL checks and 96 Node checks against synthetic PostgreSQL 17 | Linux, 20 min |
| Chromium A + B | all spec files split lexically before `program` (412 + 377), fail-fast off | one worker each, 45 min each including 15 for install and 24 for tests |
| WebKit | all 21 original files (284 tests) in original collection order | single macos-15-intel worker, 35 min global, 38 min external step |
| PWA | both original waiting-worker and failed-install transitions, 10 repetitions each | fresh Playwright invocation on that Mac, 7 min step even after suite failure if setup completed and job remains live |
| Astra | Node, mobile Chromium (212), WebKit (53) | Linux and Intel Mac, 32 and 20 min |
| Train | both engines (14), both picker sequences repeated five times (10) | same Intel Mac, 7 and 5 min steps |
| Journal | pinned real PostgREST, 17 checks and all 96 DB regression checks in the second environment | Linux, 15 min |

Astra, Train and Journal run on PRs, main and disposable `codex/qualification-stack-*` pushes. For other branch pushes their explicit skipped disposition is required. Core jobs are always mandatory. The three overlapping suites retain their separate environments and repetition semantics. The extra identical pre-runs of Goals, EKF and PWA units are absorbed by the all-files runner. No project, test deadline, assertion, repetition or retry policy changed.

A single Apple job has a 95-minute outer budget covering setup, a 38-minute primary step, two checkpoints, repetitions and the applicable supplemental steps. The outer limit reserves time for failure collection. PR run [49355317260](https://github.com/Velazquick/big-gains/actions/runs/49355317260) spent 21m51s in the ordered collection and exhausted the former 25-minute budget during repeats. Push [49355306791](https://github.com/Velazquick/big-gains/actions/runs/49355306791) reached only 219 of 304 starts under degraded conditions. The global cutoff aims to flush evidence before the outer watchdog. Splitting that ordered lifetime or paying for another Mac acquisition could mask a native failure or increase queue time. Intel retains Apple networking after ARM acquisition failures. Record allocation lag separately. Revisit budgets using observed queue, execution, worker churn and resource data.

Two separate Intel jobs received no runner in [49369040531](https://github.com/Velazquick/big-gains/actions/runs/49369040531). Keep the Astra WebKit, Train and picker sequences in separate Playwright processes on the same Mac after the protected order and repetitions. The gate independently requires all three receipts on extended runs. Distributing Chromium and PostgreSQL across Linux hosts still allows feedback before the Mac is assigned.

On Windows with four or more logical CPUs the normal local invocation uses two workers after the download group. Four-worker runs on three candidates had maximum worker cleanup times of 176, 60 and 98 seconds. This is a containment experiment. Use the unchanged direct Playwright CLI for a dedicated higher-concurrency diagnostic. Both full modes remain mandatory.

Two timer cases set only Date at the minute boundary. Actual intervals must paint the first decrement. Exact initial display, the next second and an exact persisted deadline avoid the impossible seconds field of 60.

## Evidence and failure handling

1. Run `npm run check:release`, `npm run test:release` and focused tests before both full local modes in [TESTING.md](../TESTING.md). Use `node scripts/qualification/run.mjs browser chromium-a` or another lane for focused diagnosis. Install the appropriate browser binaries first. Use a clean checkout and free port 4173.
2. Each browser invocation performs independent discovery. Compare project, file, hierarchical title and repetition index against the complete plan. The per-file floors in `scripts/qualification/minimums.json` prevent silent inventory loss below baseline. Updating those floors or changing scope requires explicit coverage review. Node contracts require a successful exit and complete TAP counts with zero skipped, cancelled, failed or pending tests.
3. Download `qualification-<attempt>-*` artifacts into distinct directories. Receipts are published only after completion. The gate compares the exact SHA, candidate, tree, run and attempt for every receipt, requires every applicable job outcome, and independently recomputes expected browser identities. A partial rerun cannot borrow previous-attempt evidence. A diagnostic run with marked worker bytes cannot qualify. A job, step or workflow timeout remains a failure even if a test printed a success summary.
4. Retain the original run URL, logs, JSONL progress and steps, native snapshots and `diagnostics-*` reports including failed traces, videos and screenshots. WebKit checkpoints before repetitions. Process samples report aggregate RSS in KiB and may include shared pages. A hard host loss can prevent artifact upload. Use the last streamed heartbeat and case line and record unavailable evidence explicitly. Keep proof for 14 days and browser diagnostics for seven in Actions. Archive before expiry.
5. Preserve ordinary native download events, file reads and payload assertions. Separate event, file availability and read timings. Wait for the expected interactive profile after navigation where a test requires the runtime. Keep tests that exercise pre-interactive, recovery and service-worker transitions on their original paths. Do not serialize recovery behind registration to mask [#132](https://github.com/Velazquick/big-gains/issues/132).
6. Apply the [release runbook](RELIABILITY_RELEASE_RUNBOOK.md) to failures and all rerun decisions. Preserve independent review, branch protection, hosted registration verification, owner authorization and the existing Pages environment and artifact checks. No automated result grants iPhone, installed-PWA or VoiceOver acceptance.
