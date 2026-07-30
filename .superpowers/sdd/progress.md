Plan: docs/superpowers/plans/2026-07-13-southstar-library-startup-reconcile.md
Status: executing directly in the primary agent

Task 1: complete (commits ab6a7ba..f42cf10, review clean)
Task 2: complete (commits f42cf10..8d1d2de, review clean)
Task 3: complete (commits 8d1d2de..81d096a, review clean)
Task 4: complete (commits 1be0a8f..b3d0824, review approved)
Task 5: complete (commits a5cb7ba..f412ebf, review approved)
Task 6: complete (commits 4fc4d38..39710ea, review approved; live Case 32 E2E deferred)

Plan: docs/superpowers/plans/2026-07-13-southstar-staged-goal-validation-implementation-plan.zh.md
Status: executing with subagent-driven development
Scope: Session Presentation plan is deferred by user; execute only Goal/Requirement/Validation/Visual Contract/DAG plan.
Baseline: clean worktree npm test had 312/314 passing; web dependency resolution was fixed by npm --prefix web install, while the existing Operator sidebar selector failure remains pre-existing.
Task 1: complete (commits fe97dcb..5b5d6f0, review clean)
Task 2: complete (commits 5b5d6f0..5f6bf24, review clean; minor note: conflicting singular/plural host selection inputs are not normalized yet)
Task 3: complete (commits 5f6bf24..406c1c3, review clean; full postgres-run-api has 2 known Library fixture/readiness failures)
Task 4: complete (commits 406c1c3..c6a0daa, review clean; full run-goal has 5 known /tmp EACCES discovery failures)
Task 5: complete (commits c6a0daa..8795842, review clean; file-backed validation edges are version-pinned and lifecycle-safe)

Plan: docs/superpowers/plans/2026-07-28-domain-neutral-task-result-observation-contract-implementation-plan.zh.md
Status: executing directly in the primary agent (subagents explicitly disabled by user)
Baseline: branch codex/case33-bookkeeping-e2e at 4f59c7e with preserved dirty Case 33 diagnostics; no commits authorized for this implementation run.

Task 1: complete — universal TaskResultContract v2 and HostObservation v1 are implemented.
Task 2: complete — Library artifact/evaluator/tool files were migrated to strict v2 schemas.
Task 3: complete — runner, Pi harness, HTTP callback, and Postgres callback now use the frozen result contract.
Task 4: complete — removed obsolete v1 test suites, stale callback/root-session/static-gate cases, deterministic sandbox regressions, the retired evidence-packet suite, two orphaned dynamic-workflow suites, and six Postgres cases that still constructed `schema-evaluator-v1`/`requiredFields` manifests; removed their npm scripts. Remaining Tork/work-item/Library tests use current result-contract and Library v2 fixtures. No compatibility code was added. Real Postgres `npm run test:v2` passes 632/632.
Task 5: in progress — removed the legacy evidence-kind fields from Goal Requirement drafts, validation bindings, coverage, context, evaluator compiler/read models, Library import constraints, planner patches, and active UI types. Coverage now uses `southstar.goal_requirement_coverage.v2`; stored v1 projections and unknown legacy fields fail closed. Focused gates, TypeScript, web build, and the full Postgres v2 suite pass. Real Case 33 segmented/head-to-tail verification remains.
