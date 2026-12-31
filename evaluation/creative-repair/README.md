# Creative repair diagnostics

Issue #271. Twenty-four public defect and correction cases cover Canvas, GLSL,
3D scenes and audiovisual traces. Each diagnostic binds its target, version,
first failure, unchanged controls, local patch scope and rollback operation.
The intentionally blank output case fails execution before evidence can count
as a repair. An otherwise successful result that edits tests or locked
controls fails scope. The shared evaluator records candidate attempts and a
bounded repair separately.

Run `pnpm test evaluation/creative-repair`. Restore original source and seed
to roll back. Language-specific execution, hidden acceptance suites and
independent reviewers remain required for qualification.
