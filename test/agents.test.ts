import { describe, expect, test } from "bun:test";
import { agentCatalog, agentSpec, agentSystemPrompt, primaryAgents } from "../src/agent/agents.ts";

describe("agent catalog", () => {
  test("ships build/plan primaries plus the specialist sub-agents", () => {
    const catalog = agentCatalog();
    expect(catalog.map((agent) => agent.name)).toEqual([
      "build", "plan", "general", "explore", "planner", "coder",
      "researcher", "explorer", "debugger", "tester", "reviewer", "documentation",
    ]);
    expect(primaryAgents(catalog).map((agent) => agent.name)).toEqual(["build", "plan"]);
  });

  test("atlascode.json agents override and extend the defaults", () => {
    const catalog = agentCatalog({
      build: { description: "my builder", prompt: "BUILD PROMPT", mode: "subagent" },
      reviewer: { description: "reviews diffs" },
    });
    expect(agentSpec(catalog, "build")).toMatchObject({
      description: "my builder",
      prompt: "BUILD PROMPT",
      mode: "subagent",
    });
    expect(agentSpec(catalog, "reviewer")).toMatchObject({ mode: "subagent", description: "reviews diffs" });
    expect(primaryAgents(catalog).map((agent) => agent.name)).toEqual(["plan"]);
  });

  test("a custom prompt replaces the built-in one", () => {
    expect(agentSystemPrompt({ name: "x", description: "", mode: "all", prompt: "CUSTOM" }, "/work")).toBe(
      "CUSTOM\n\nWorkspace: /work",
    );
    expect(agentSystemPrompt(undefined, "/work")).toContain("atlascode");
  });
});
