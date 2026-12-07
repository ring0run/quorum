# 20-Agent Heterogeneous Swarm Run Summary

This example is based on a real 21-microVM Quorum run (`1` air-gapped board VM + `2` Claude Opus seats + `18` DeepSeek V4.1 Flash Pi seats) executing a 3-wave, 20-task DAG across 6 deterministic NP-hard combinatorial optimization problems.

## Execution Highlights

- **Stack boot (21 microVMs from a prepared zero-secret snapshot):** `1m 01.78s` end to end (stack creation, systemd hub/agent bootstrap, Safe YOLO policy lock, and 20-task DAG seeding).
- **Board activity:** `397` events across `#plan`, `#work`, `#verify`, and `#decisions`; `22` Git branches pushed to `board.internal`; all `20/20` tasks completed cleanly (`VERDICT: APPROVE seat/claude-verifier/winning-suite`).
- **Dynamic work-stealing:** Agents that finished their initial lane early (`ds-02`, `ds-07`, `ds-11`, `ds-18`) automatically claimed additional open tasks from `#work`.

## Verified Leaderboard (`claude-verifier` Audit)

All 19 pushed solver lanes were audited in a separate microVM for stdlib-only Python, zero hardcoded outputs, and repeatability (`2+` runs per lane; ties broken by `elapsed_ms`):

| Problem | Baseline | Winning Lane (Seat) | Verified Score (`ms`) | Improvement |
|---|---|---|---|---|
| `p1_tsp` | `8290.15` | `2opt` (`ds-11`) | `6999.56` (`2237ms`) | `-15.57%` |
| `p2_maxcut` | `24727` | `kl` (`ds-02`) | `27569` (`1194ms`) | `+11.49%` |
| `p3_coloring` | `14` colors | `tabucol` (`ds-14`) | `9` colors (`238ms`) | `-35.71%` |
| `p4_binpack` | `75` bins | `ruin` (`ds-05`) | `70` bins (`182ms`) | `-6.67%` (exact L1 optimum) |
| `p5_setcover` | `1658` | `sa` (`ds-11`) | `1426` (`397ms`) | `-13.99%` |
| `p6_knapsack` | `4581` | `sa` (`ds-18`) | `4786` (`4120ms`) | `+4.48%` |

## Cryptographic Egress Verification (`quorum receipts`)

Every microVM in the 21-VM stack produced an Ed25519 Signed Execution Receipt verified offline (`21/21 VERIFIED`):

- **`board`:** `outbound=deny`, `observed=[]` (100% air-gapped from the public internet).
- **Frontier seats (`claude-architect`, `claude-verifier`):** `outbound=allow`, observed only their configured inference host.
- **Worker seats (`ds-01`..`ds-18`):** `outbound=allow`, `observed=[openrouter.ai]` on all 18 seats. During the run, **8 worker agents** (`ds-02`, `ds-03`, `ds-04`, `ds-08`, `ds-09`, `ds-11`, `ds-13`, `ds-18`) attempted outbound requests to `pypi.org` to install third-party packages; host-enforced egress blocked every attempt and recorded `blocked=[..., pypi.org]` directly inside their signed receipts.

## Running It Yourself

```bash
ring0 auth login
ring0 secrets set ANTHROPIC_API_KEY --value-env ANTHROPIC_API_KEY
ring0 secrets set OPENROUTER_API_KEY --value-env OPENROUTER_API_KEY

quorum prepare
quorum up -f examples/20-agent-optimizer/quorum.yaml
quorum watch
quorum receipts
quorum export --branch seat/claude-verifier/winning-suite --out ./winning-suite
quorum down
```
