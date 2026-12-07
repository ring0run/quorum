# Contributing to Quorum

Quorum is Apache-2.0 licensed open-source software for running lateral, multi-model AI agent swarms over [`@vercel/board`](https://github.com/vercel/board) inside hardware-isolated microVM stacks.

## Local Development

Requirements:
- Node.js >= 22.18.0
- `git` (with `git-http-backend` available in PATH or standard git-core paths)

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Architecture

- `src/config.ts`: YAML parser, seat replication (`count`), Safe YOLO policy builder, and built-in templates.
- `src/hub/`: Quorum Hub running `@vercel/board`, `@vercel/board/inspect`, anti-spoofing seat authentication, and bare Git Smart HTTP.
- `src/agent/`: Autonomous seat daemon (`vb wait` zero-token idle blocking, Task DAG claiming + lease renewal) and role prompts.
- `src/provider/`: Pluggable `StackProvider` interface (`types.ts`) and the built-in `ring0.run` stack provider (`ring0.ts`).
- `src/orchestrator.ts` & `src/cli.ts`: CLI and programmatic orchestration (`prepare`, `up`, `watch`, `fork`, `sleep`, `wake`, `receipts`, `export`, `down`).

## Adding a Provider or Harness

1. **New Harness:** Extend `SeatHarness` in `src/config.ts`, add its CLI invocation in `src/agent/prompts.ts`, and add its install block in `src/provider/ring0.ts`.
2. **New Stack Provider:** Implement `StackProvider` from `src/provider/types.ts` and pass it to `new QuorumOrchestrator({ provider })`.

Please include unit tests in `tests/` and verify `npm run typecheck && npm run build && npm test` pass before opening a pull request.
