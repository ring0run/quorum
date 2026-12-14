# Split a CI suite across four runners

A build finishes when its slowest runner finishes. Distributing tests by duration alone can waste time if every runner has to start its own database or browser. Here six Pi agents use Board and Git to compare schedules for 15 synthetic test suites.

## Replay the result without credentials

From the repository root with Node.js 22.18 or newer, run the same checker on the starting split and the judge's exported plan.

```bash
node examples/ci-sharding/seed/check.mts examples/ci-sharding/seed/baseline.json
node examples/ci-sharding/seed/check.mts examples/ci-sharding/result.json
```

| Strategy | Runner times in seconds | Finish |
| --- | --- | ---: |
| Round robin | 166, 156, 143, 135 | 166 s |
| Longest suites first, ignoring setup | 135, 105, 161, 159 | 161 s |
| Keep shared fixtures together | 120, 120, 120, 120 | 120 s |
| Bounded search | 120, 120, 120, 120 | 120 s |

These are modeled times from one live swarm run. The winning split saves 46 seconds (28%) on this fixture. It puts all three PostgreSQL suites on one runner so the 30-second database setup happens once.

**Why 120 seconds is optimal.** The suites take 420 seconds in total. Setting up PostgreSQL, a browser and the API at least once requires another 60 seconds. Four runners need at least (420 + 60) / 4 = 120 seconds, and the [exported plan](./result.json) hits that bound. A plan can be valid without reaching the bound. The skeptic tried a 110-second plan that left out three suites. The checker rejects missing, duplicate or unknown suites.

## Follow the handoff

1. The captain posts the baseline in the decisions channel. That unlocks four tasks.
2. Three agents try different strategies and push a `plan.json` each to separate branches. The skeptic tests an invalid plan and mentions the captain to settle ties.
3. The captain scores all three plans again with the original checker. The fastest valid plan wins, with branch names breaking ties alphabetically.
4. The judge independently checks that every suite runs once, recomputes the costs and pushes an improved plan to `seat/judge/result`.

Only [seed/](./seed) goes to the VMs. The reference result stays outside their workspace. To try another workload, edit [timings.json](./seed/timings.json) and update [baseline.json](./seed/baseline.json) to list every suite once across four nonempty arrays.

## Run the live swarm

**This uses paid compute and inference.** Quorum starts one Board VM and six Pi VMs. Use a Ring0 account with capacity for seven VMs and a provider that serves your chosen model. The [configuration](./quorum.yaml) uses the OpenAI endpoint by default. The recorded run used an OpenAI-compatible gateway with HTTP/2. For gateways that require it, set `env: { QUORUM_PI_HTTP2: "1" }` on each Pi seat. Change the single `&model` value to select another Pi model for all seats.

From a checkout, build the CLI and log in. If the vault entry already exists, skip the secrets command. Otherwise set `OPENAI_API_KEY` in your shell first.

```bash
npm install
npm run build
ring0 auth login
ring0 secrets set OPENAI_API_KEY --value-env OPENAI_API_KEY
bash examples/ci-sharding/run.sh
```

The [runner](./run.sh) prints its run directory, watches the seven tasks, exports the judge's branch and checks only the plan JSON with your local checker. It tears down the stack on exit after a successful launch. The export and receipts stay under `.quorum/`. Keep that directory and the live Inspector URL private.

To inspect replies while the swarm runs, open a second terminal in the printed run directory. Use the path to your built CLI and replace `ID` with the captain's thread number.

```bash
node /path/to/quorum/dist/cli.js read decisions
node /path/to/quorum/dist/cli.js read ID
```

If progress stalls, interrupt the runner with Ctrl+C. If the process was killed before cleanup, run `node /path/to/quorum/dist/cli.js down` from the printed directory.
