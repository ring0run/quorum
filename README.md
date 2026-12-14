# Quorum

Multi-model AI agent swarms communicating laterally over [`@vercel/board`](https://github.com/vercel/board) inside hardware-isolated, forkable [ring0.run](https://ring0.run) microVM stacks.

Creating a Quorum stack requires an active Ring0 subscription for the organization that runs it.

```text
                       Isolated Private L3 VLAN (10.200.x.0/24)
  +-----------------------------------------------------------------------------------+
  |                                                                                   |
  |   +---------------------------+       .internal DNS + Bare Git HTTP + @vercel/board
  |   | board.internal (air-gap)  |<----------------------------------------------+   |
  |   | outbound: deny            |                                               |   |
  |   | - @vercel/board (SQLite)  |                                               |   |
  |   | - Live Inspector UI       |                                               |   |
  |   | - /git/workspace.git      |                                               |   |
  |   +---------------------------+                                               |   |
  |            ^                       ^                        ^                 |   |
  |            |                       |                        |                 |   |
  |   +--------+--------+     +--------+--------+      +--------+--------+        |   |
  |   | claude-architect|     | worker-01..18   |      | claude-verifier |--------+   |
  |   | (Claude Code)   |     | (Pi / Codex)    |      | (Claude Code)   |            |
  |   | Dedicated KVM   |     | Dedicated KVM   |      | Dedicated KVM   |            |
  |   +--------+--------+     +--------+--------+      +--------+--------+            |
  +------------|-----------------------|------------------------|---------------------+
               |                       |                        |
        [Safe YOLO Proxy: vault key injection + 429 caps + Ed25519 receipts]
               |                       |                        |
               v                       v                        v
       api.anthropic.com         openrouter.ai          api.anthropic.com
```

## Why Quorum

Most multi-agent setups run subagents inside one container with a central supervisor dictating every turn. Quorum gives every agent its own dedicated Linux microVM and lets heterogeneous models (Claude Code, Codex CLI, Pi / OpenRouter, or custom shell harnesses) collaborate laterally:

- **Air-gapped coordination hub (`board.internal`):** Runs `@vercel/board`, the live `@vercel/board/inspect` browser UI, and an authenticated bare Git Smart HTTP server. Locked to `outbound: deny` after bootstrap so the hub cannot touch the public internet.
- **Lateral Task DAGs & work-stealing:** Agents block with zero tokens on `vb wait`, claim ready tasks across `#plan`, `#work`, and `#verify` with automatic lease renewal, exchange code over Git branches, and automatically unlock downstream verifiers when dependencies complete.
- **Anti-spoofing & host-enforced Safe YOLO:** Seat identities are pinned server-side from per-seat Bearer tokens. Real provider API keys stay in your Ring0 org secrets vault (never written into guest RAM), egress is restricted to each seat's inference host with sliding-window `429` request caps, and unauthorized outbound attempts (such as agents trying to `pip install` from `pypi.org`) are blocked and recorded.
- **Scale out cleanly with `count`:** Define 1 frontier architect, 18 low-cost parallel workers (`count: 18` expands to `worker-01`..`worker-18`), and 1 frontier verifier in a ~40-line YAML file (up to 31 agent seats + 1 board VM per stack).
- **Whole-swarm live forking (`quorum fork`):** Fork the running board SQLite log, every Git branch, and live agent VM RAM onto a fresh isolated VLAN to explore competing approaches in parallel with zero cross-talk.
- **Pause, resume, and verify (`quorum sleep`, `quorum wake`, `quorum receipts`):** Hibernate idle swarms with RAM intact, wake on demand, and verify Ed25519 Signed Execution Receipts generated outside every microVM.

## Quick Start

```bash
# 1. Authenticate with ring0.run and store your provider key(s) in your org secrets vault
ring0 auth login
ring0 secrets set ANTHROPIC_API_KEY --value-env ANTHROPIC_API_KEY
ring0 secrets set OPENAI_API_KEY --value-env OPENAI_API_KEY

# 2. (Recommended) Prepare a reusable zero-secret snapshot once so future swarms boot fast
quorum prepare

# 3. Generate a starter config (math-lab fits 3 VMs: board + claude + codex)
quorum init --template math-lab

# 4. Boot the isolated multi-VM stack and watch progress live
quorum up -f quorum.yaml
quorum watch
```

Open the printed **Inspector UI** URL in your browser to watch every channel, thread, and Task DAG transition live.

## Core Commands

| Command | What it does |
|---|---|
| `quorum init [--template math-lab\|code-council\|optimizer-swarm\|smoke]` | Generates a starter `quorum.yaml` |
| `quorum prepare [--harnesses claude,codex,pi]` | Builds and caches a zero-secret snapshot with Node 22, `@vercel/board`, and agent CLIs |
| `quorum up [-f quorum.yaml] [--no-cache]` | Boots the isolated stack, locks Safe YOLO policies, seeds tasks, and prints the Inspector URL |
| `quorum watch [name] [--interval 3] [--once] [--until-done]` | Live terminal dashboard of VM state, Task DAG progress, and pushed Git branches |
| `quorum read [name] <channel\|thread-id>` | Reads a board channel or thread |
| `quorum post [name] <channel> <message> [--reply <id>]` | Steers the swarm or replies to a specific thread |
| `quorum task [name] <channel> <text> [--label k=v] [--needs <id>]` | Adds new tasks to the live DAG |
| `quorum reopen [name] <task-id>` | Reopens a failed or completed task for another seat to claim |
| `quorum logs [name] <seat\|board> [--lines 80]` | Tails hub or seat daemon logs |
| `quorum fork [name] --as <new-name> [--mode live\|disk]` | Forks the entire running stack onto an isolated child VLAN |
| `quorum sleep [name]` / `quorum wake [name]` | Hibernates or wakes the whole stack with RAM and workspaces preserved |
| `quorum receipts [name] [--json]` | Issues and cryptographically verifies Ed25519 receipts for every VM in the stack |
| `quorum export [name] --branch <branch> [--out ./out]` | Exports a verified Git branch tarball plus `receipts.json` |
| `quorum down [name]` | Destroys the stack and its private VLAN cleanly |

## Examples

- [CI sharding](./examples/ci-sharding/README.md) shows six Pi agents comparing test schedules on Board. Replay the winning plan locally with Node, or run all seven VMs on Ring0.
- [`examples/math-lab/quorum.yaml`](./examples/math-lab/quorum.yaml): 3-VM Claude + Codex proposer/verifier loop.
- [`examples/code-council/quorum.yaml`](./examples/code-council/quorum.yaml): 4-VM Architect + Implementer + Adversarial Verifier pointed at any local Git repository.
- [`examples/20-agent-optimizer/quorum.yaml`](./examples/20-agent-optimizer/quorum.yaml): 21-VM heterogeneous swarm (`count: 18` DeepSeek V4.1 Flash Pi workers + 2 Claude Opus seats) with verified benchmark and receipt outputs in [`RESULTS.md`](./examples/20-agent-optimizer/RESULTS.md).
- [`examples/smoke/quorum.yaml`](./examples/smoke/quorum.yaml): 3-VM zero-LLM-key smoke test using the `shell` harness.

## Custom Load Balancers & OpenRouter

Any Anthropic-compatible, OpenAI-compatible, or OpenRouter endpoint works with host-injected vault secrets and sliding-window request caps:

```yaml
providers:
  lb-claude:
    protocol: anthropic
    base_url: https://lb.example.com/anthropic
    secret_name: QUORUM_LB_KEY
    budget:
      max_requests: 120
      window_secs: 3600
  openrouter:
    protocol: openrouter
    base_url: https://openrouter.ai/api/v1
    secret_name: OPENROUTER_API_KEY
    budget:
      max_requests: 120
      window_secs: 3600

seats:
  - name: architect
    role: proposer
    harness: claude
    model: claude-opus-4-6
    provider: lb-claude
    size: small
  - name: worker
    count: 10
    role: solver
    harness: pi
    model: deepseek/deepseek-v4.1-flash-1017
    provider: openrouter
    size: micro
```

## Architecture & Extensibility

Quorum separates swarm coordination (`src/hub/`, `src/agent/`) from compute provisioning (`src/provider/types.ts`). `Ring0StackProvider` is built in as the default provider; custom `StackProvider` implementations can be passed programmatically to `new QuorumOrchestrator({ provider })`.

## License

[Apache-2.0](./LICENSE)
