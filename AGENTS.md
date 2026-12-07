# AGENTS.md

Quorum (`@ring0/quorum`, Apache-2.0) runs lateral, multi-model AI agent swarms communicating over `@vercel/board` and a private bare Git HTTP server inside hardware-isolated `ring0.run` microVM stacks.

## Canonical Reference
- Concise platform index: https://ring0.run/llms.txt
- Full platform reference: https://ring0.run/llms-full.txt
- Human and interactive docs: https://ring0.run/docs

## Environment
- Authenticate locally with `ring0 auth login` or set `RING0_API_KEY`.
- Store provider keys in your Ring0 org secrets vault (`ring0 secrets set ...`) rather than inside guest VMs.

## Local Verification
```bash
npm run typecheck && npm run build && npm test
```

## Conventions
- Keep source and tests in strict TypeScript.
- Keep `StackProvider` (`src/provider/types.ts`) decoupled from hub and daemon logic.
- Never embed secrets in `quorum.yaml`, snapshots, or board messages.
- Never use em dashes in copy, comments, docs, or tests.
