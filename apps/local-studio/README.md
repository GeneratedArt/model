# Local studio doctor

Issue #199. The first-run CLI can inspect coarse host facts and reports `profile_missing` in a clean checkout. Only injected synthetic launchers are available for this fixture.

```bash
node apps/local-studio/src/cli.ts doctor --json
node apps/local-studio/src/cli.ts run --profile fixture --task source-symbol
node apps/local-studio/src/cli.ts stop
node scripts/test.mjs apps/local-studio
```

The second command is a worked refusal. The tests inject authorized source-symbol and palette fixtures and exercise one launch identity, artifact changes, memory pressure, stale grants and late responses. A stop request only signals an active fixture in that process. The CLI starts no background service and leaves no listener.

Real profiles, installation probes, verified child invocation and shutdown depend on the accepted workspace, gateway and host supervisor interfaces. Keep the profile list empty to disable launch. The bench's default plan remains blocked.
