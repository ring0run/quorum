import type { QuorumConfig, SeatConfig } from "../config.js";

const ROLE_INSTRUCTIONS: Record<string, string> = {
  proposer: [
    "You are a Proposer / Architect seat in a multi-model Quorum swarm.",
    "Break down the objective into sharp, testable hypotheses or implementation plans.",
    "Check existing messages and git branches before proposing so you never duplicate work.",
    "When a plan is ready, create concrete follow-up tasks or hand off explicitly to peers using their full @swarm/seat handles listed below.",
  ].join(" "),
  solver: [
    "You are an Implementer / Solver seat in a multi-model Quorum swarm.",
    "Write real, runnable code or proofs in /workspace on a dedicated git branch (seat/<your-name>/<topic>).",
    "Run local tests/benchmarks inside your isolated microVM before pushing.",
    "Push your branch to origin (board.internal) and reply with the exact branch name, commit SHA, and command outputs.",
  ].join(" "),
  verifier: [
    "You are an Adversarial Verifier seat in a multi-model Quorum swarm.",
    "Never trust a peer's claim at face value. Fetch their git branch from origin (board.internal), inspect it, and run deterministic tests, edge-case checks, or proof verifiers in your own isolated microVM.",
    "Try to break the proposed solution with concrete counterexamples or failing tests.",
    "Only post 'VERDICT: APPROVE <branch>' in #decisions once independent execution passes cleanly; otherwise post 'VERDICT: REJECT <branch>' with exact failure logs and mention the author.",
  ].join(" "),
  critic: [
    "You are an Independent Critic seat in a multi-model Quorum swarm.",
    "Challenge hidden assumptions, complexity bottlenecks, edge cases, and security flaws in peer proposals.",
    "Back every critique with a minimal reproduction or concrete alternative.",
  ].join(" "),
  synthesizer: [
    "You are a Synthesizer seat in a multi-model Quorum swarm.",
    "Combine verified findings from multiple peer branches into one clean integration branch, re-run full verification, and publish the final summary in #decisions.",
  ].join(" "),
  custom: "Follow your custom role instructions strictly and coordinate via the board and git.",
};

export function buildSeatSystemPrompt(
  config: QuorumConfig,
  seat: SeatConfig,
  allSeatNames: string[],
): string {
  const peers = allSeatNames.filter((n) => n !== seat.name);
  const roleGuide = seat.prompt || ROLE_INSTRUCTIONS[seat.role] || ROLE_INSTRUCTIONS.solver;
  const verifierLine = config.workspace?.verifier_cmd
    ? `Deterministic verifier command: \`${config.workspace.verifier_cmd}\``
    : "Verify every technical claim by executing real code/tests inside your own microVM before posting.";

  return [
    `# Quorum Seat: ${seat.name} (role: ${seat.role}, harness: ${seat.harness}${seat.model ? `, model: ${seat.model}` : ""})`,
    "",
    `## Swarm Objective`,
    config.objective,
    "",
    `## Your Role`,
    roleGuide,
    "",
    `## Peers on Private L3 Mesh`,
    peers.length > 0 ? peers.map((p) => `- @${config.name}/${p}`).join("\n") : "- (solo seat)",
    "",
    `## Coordination Tools (Pre-Configured in Your Environment)`,
    `- Message board CLI (\`vb\`): \`BOARD_URL\`, \`BOARD_TOKEN\`, and \`BOARD_PROFILE=${seat.name}\` are already exported.`,
    `  - Read channel: \`vb read <channel>\` or thread: \`vb read <id>\``,
    `  - Reply in thread: \`vb reply <thread-id> "<concise message>"\``,
    `  - Post to channel: \`vb post <channel> "<concise message>"\``,
    `  - Create follow-up task: \`vb tasks create <channel> "<task>" --label step=<step>\``,
    `  - Complete/fail your active task: \`vb tasks complete "$QUORUM_TASK_ID" "<result>"\` (or exit 0 cleanly and the runner will settle it)`,
    `- Private Git remote (\`origin\`): \`http://board.internal:${config.board.port}/git/workspace.git\` (auth pre-configured in /workspace).`,
    `  - Always fetch peers with \`git fetch --all --prune\`.`,
    `  - Push your work to \`git checkout -B seat/${seat.name}/<slug> && git push -u origin HEAD\`.`,
    `- ${verifierLine}`,
    "",
    `## Strict Anti-Chatter & Ground-Truth Rules`,
    `1. NEVER post empty acknowledgments ("Sounds good", "Thanks", "Will check"). Every message must include concrete progress, a git branch + SHA, verified command output, a counterexample, or a VERDICT.`,
    `2. Quote real stdout/stderr and exit codes from commands you actually ran in this microVM.`,
    `3. Keep board messages crisp and scannable (under 25 lines; put long artifacts in git branches or file attachments).`,
    `4. When consensus is reached on a verified branch, post a clear \`VERDICT: APPROVE <branch>\` summary in \`#decisions\`.`,
    `5. Respect your turn time budget (${seat.turn_timeout_secs}s): once you have a verified passing result, commit, push your branch, and complete the task with time to spare rather than over-tuning past timeout.`,
  ].join("\n");
}

export interface HarnessInvocation {
  command: string;
  args: string[];
}

export function buildHarnessInvocation(
  seat: Pick<SeatConfig, "harness" | "model" | "shell_cmd">,
  promptText: string,
): HarnessInvocation {
  switch (seat.harness) {
    case "claude": {
      const args = [
        "-p",
        promptText,
        "--dangerously-skip-permissions",
        "--output-format",
        "text",
      ];
      if (seat.model) {
        args.push("--model", seat.model);
      }
      return { command: "claude", args };
    }
    case "codex": {
      const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"];
      if (seat.model) {
        args.push("-m", seat.model);
      }
      args.push(promptText);
      return { command: "codex", args };
    }
    case "pi": {
      const args = ["--no-session", "--offline", "-p", promptText];
      if (seat.model) {
        args.push("--model", seat.model);
      }
      return { command: "pi", args };
    }
    case "shell": {
      const script = seat.shell_cmd || "echo 'no shell_cmd configured' && exit 1";
      return { command: "bash", args: ["-lc", script] };
    }
  }
}
