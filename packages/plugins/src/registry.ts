import { PluginRegistry } from "@ffimpl/core";
import { LocalJsonlBacklogPlugin } from "./local-backlog.js";
import { LocalGitRepoPlugin } from "./local-git.js";
import {
  CodingAgentWorkerPlugin,
  PlannerAgentWorkerPlugin,
  ReviewerAgentWorkerPlugin,
  ShellWorkerPlugin,
} from "./local-worker.js";
import { CliAgentWorkerPlugin } from "./cli-agent-worker.js";
import { AcpWorkerPlugin } from "./acp-worker.js";
import {
  HoldoutSuiteGatePlugin,
  HumanGatePlugin,
  PolicyGatePlugin,
  ReviewerAgentGatePlugin,
  ShellGatePlugin,
} from "./local-gate.js";
import {
  HttpHealthProbePlugin,
  LocalHealthProbePlugin,
  LocalReleaseTargetPlugin,
} from "./local-target.js";
import {
  GitHubChecksGatePlugin,
  GitHubIssuesBacklogPlugin,
  GitHubPullRequestTargetPlugin,
  GitHubRepoPlugin,
} from "./github-plugin.js";
import { LinearBacklogPlugin } from "./linear-plugin.js";
import { LlmJudgeGatePlugin } from "./llm-judge.js";
import { BrowserVerifyGatePlugin } from "./browser-verify.js";
import { DockerTwinPlugin, MockTwinPlugin, ProcessTwinPlugin } from "./twin-plugin.js";
import { RpcGatePlugin, RpcWorkerPlugin } from "./rpc-plugin.js";

/**
 * Creates the standard local-first + real-world pluggable Node PluginRegistry.
 */
export function createDefaultPluginRegistry(): PluginRegistry {
  const registry = new PluginRegistry();

  // Backlogs
  registry.registerBacklog(new LocalJsonlBacklogPlugin());
  registry.registerBacklog(new GitHubIssuesBacklogPlugin());
  registry.registerBacklog(new LinearBacklogPlugin());

  // Repos
  registry.registerRepo(new LocalGitRepoPlugin());
  registry.registerRepo(new GitHubRepoPlugin());

  // Workers (deterministic, live LLM APIs, CLI coding agent harnesses, and JSON-RPC)
  registry.registerWorker(new ShellWorkerPlugin());
  registry.registerWorker(new CodingAgentWorkerPlugin("coding-agent"));
  registry.registerWorker(new CodingAgentWorkerPlugin("llm-agent"));
  registry.registerWorker(new CodingAgentWorkerPlugin("anthropic"));
  registry.registerWorker(new CodingAgentWorkerPlugin("openai"));
  registry.registerWorker(new CodingAgentWorkerPlugin("gemini"));
  registry.registerWorker(new PlannerAgentWorkerPlugin());
  registry.registerWorker(new ReviewerAgentWorkerPlugin());
  registry.registerWorker(new CliAgentWorkerPlugin("claude-code"));
  registry.registerWorker(new CliAgentWorkerPlugin("codex"));
  registry.registerWorker(new CliAgentWorkerPlugin("gemini-cli"));
  registry.registerWorker(new CliAgentWorkerPlugin("pi"));
  registry.registerWorker(new CliAgentWorkerPlugin("command-agent"));
  registry.registerWorker(new AcpWorkerPlugin("acp"));
  registry.registerWorker(new AcpWorkerPlugin("agy"));
  registry.registerWorker(new AcpWorkerPlugin("opencode"));
  registry.registerWorker(new AcpWorkerPlugin("goose"));
  registry.registerWorker(new AcpWorkerPlugin("copilot"));
  registry.registerWorker(new AcpWorkerPlugin("cursor"));
  registry.registerWorker(new AcpWorkerPlugin("gemini-acp"));
  registry.registerWorker(new AcpWorkerPlugin("claude-acp"));
  registry.registerWorker(new AcpWorkerPlugin("codex-acp"));
  registry.registerWorker(new RpcWorkerPlugin());

  // Gates
  registry.registerGate(new ShellGatePlugin());
  registry.registerGate(new HoldoutSuiteGatePlugin());
  registry.registerGate(new PolicyGatePlugin());
  registry.registerGate(new HumanGatePlugin());
  registry.registerGate(new ReviewerAgentGatePlugin());
  registry.registerGate(new LlmJudgeGatePlugin());
  registry.registerGate(new BrowserVerifyGatePlugin());
  registry.registerGate(new GitHubChecksGatePlugin());
  registry.registerGate(new RpcGatePlugin());

  // Targets
  registry.registerTarget(new LocalReleaseTargetPlugin("local-release"));
  registry.registerTarget(new LocalReleaseTargetPlugin("preview"));
  registry.registerTarget(new GitHubPullRequestTargetPlugin());

  // Probes
  registry.registerProbe(new LocalHealthProbePlugin());
  registry.registerProbe(new HttpHealthProbePlugin());

  // Digital Twins
  registry.registerTwin(new ProcessTwinPlugin());
  registry.registerTwin(new DockerTwinPlugin());
  registry.registerTwin(new MockTwinPlugin());

  return registry;
}
