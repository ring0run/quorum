import { readFileSync } from "node:fs";

interface Timings {
  runners: number;
  setup: Record<string, number>;
  suites: { name: string; seconds: number; fixture: string }[];
}

const { runners, setup, suites }: Timings = JSON.parse(
  readFileSync(new URL("./timings.json", import.meta.url), "utf8"),
);

function score(plan: unknown) {
  if (!Array.isArray(plan) || plan.length !== runners) {
    throw new Error(`Expected ${runners} runners`);
  }
  const remaining = new Map(suites.map(s => [s.name, s]));
  const loads = plan.map((names: unknown) => {
    if (!Array.isArray(names) || !names.length) throw new Error("Each runner needs a suite list");
    const fixtures = new Set<string>();
    let seconds = 0;
    for (const name of names) {
      const suite = remaining.get(name);
      if (!suite) throw new Error("Unknown or repeated suite");
      remaining.delete(name);
      if (!fixtures.has(suite.fixture)) seconds += setup[suite.fixture];
      fixtures.add(suite.fixture);
      seconds += suite.seconds;
    }
    return seconds;
  });
  if (remaining.size) throw new Error(`Missing suites: ${[...remaining.keys()].join(", ")}`);

  // Every used fixture must be initialized somewhere, even in a perfect split.
  const work = suites.reduce((sum, s) => sum + s.seconds, 0);
  const fixtures = new Set(suites.map(s => s.fixture));
  const overhead = [...fixtures].reduce((sum, f) => sum + setup[f], 0);
  const lowerBound = Math.ceil((work + overhead) / runners);
  const makespan = Math.max(...loads);
  return { loads, makespan, lowerBound, provenOptimal: makespan === lowerBound };
}

try {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: node check.mts <plan.json|->");
  const plan: unknown = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
  console.log(JSON.stringify(score(plan)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
