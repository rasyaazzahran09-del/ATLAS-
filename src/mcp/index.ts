import { registerTool, unregisterTools } from "../agent/tools.ts";
import type { McpConfig } from "../settings.ts";
import { McpClient, McpHttpClient, type McpPrompt, type McpResource, type McpToolClient } from "./client.ts";

export interface McpConnection {
  name: string;
  tools: string[];
  resources: McpResource[];
  prompts: McpPrompt[];
  status: "connected" | "failed";
  error?: string;
}

export interface McpRuntime {
  connections: McpConnection[];
  toolCount: number;
  close: () => void;
  /** Reconnect a failed/disconnected server (one backoff attempt). */
  reconnect: (name: string) => Promise<boolean>;
  clients: Map<string, McpToolClient>;
}

export type McpNotice = (level: "info" | "error", message: string) => void;

export function mcpToolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function connectMcpServers(
  servers: Record<string, McpConfig>,
  onNotice: McpNotice,
): Promise<McpRuntime> {
  const connections: McpConnection[] = [];
  const clients = new Map<string, McpToolClient>();
  const registeredByServer = new Map<string, string[]>();
  let toolCount = 0;

  const connectOne = async (name: string, config: McpConfig): Promise<boolean> => {
    // Clear tools from a previous (failed) attempt before re-registering.
    const previous = registeredByServer.get(name);
    if (previous?.length) unregisterTools(previous);
    let client: McpToolClient;
    if (config.type === "remote") {
      client = await McpHttpClient.connect(name, config.url, config.headers);
    } else {
      const [command, ...args] = config.command;
      if (!command) throw new Error(`mcp ${name}: command is empty`);
      client = await McpClient.connect(name, {
        command,
        args,
        env: config.environment,
        cwd: config.cwd,
      });
    }
    clients.set(name, client);
    const tools = await client.listTools();
    const registered: string[] = [];
    for (const tool of tools) {
      const toolName = mcpToolName(name, tool.name);
      registerTool({
        name: toolName,
        // MCP tools are untrusted by default: the permission engine asks first.
        readOnly: false,
        definition: {
          type: "function",
          function: {
            name: toolName,
            description: tool.description ?? `MCP tool "${tool.name}" from server "${name}"`,
            parameters: tool.inputSchema ?? { type: "object", properties: {} },
          },
        },
        execute: (args) => client.callTool(tool.name, args),
      });
      registered.push(toolName);
    }
    registeredByServer.set(name, registered);
    const resources = (await client.listResources?.()) ?? [];
    const prompts = (await client.listPrompts?.()) ?? [];
    const existing = connections.findIndex((c) => c.name === name);
    const record: McpConnection = { name, tools: tools.map((tool) => tool.name), resources, prompts, status: "connected" };
    if (existing === -1) connections.push(record);
    else connections[existing] = record;
    toolCount = connections.reduce((n, c) => n + (c.status === "connected" ? c.tools.length : 0), 0);
    onNotice("info", `mcp ${name}: ${tools.length} tool${tools.length === 1 ? "" : "s"}, ${resources.length} resource(s), ${prompts.length} prompt(s)`);
    return true;
  };

  for (const [name, config] of Object.entries(servers)) {
    if (config.enabled === false) continue;
    try {
      await connectOne(name, config);
    } catch (error) {
      // One reconnect attempt with short backoff before giving up on this server.
      onNotice("error", `mcp ${name}: ${(error as Error).message} (retrying once)`);
      try {
        await sleep(750);
        await connectOne(name, config);
      } catch (retryError) {
        const message = (retryError as Error).message;
        onNotice("error", `mcp ${name}: ${message}`);
        const existing = connections.findIndex((c) => c.name === name);
        const record: McpConnection = { name, tools: [], resources: [], prompts: [], status: "failed", error: message };
        if (existing === -1) connections.push(record);
        else connections[existing] = record;
      }
    }
  }

  return {
    connections,
    clients,
    get toolCount() { return toolCount; },
    reconnect: async (name: string) => {
      const config = servers[name];
      if (!config) return false;
      clients.get(name)?.close();
      try {
        await connectOne(name, config);
        return true;
      } catch (error) {
        onNotice("error", `mcp ${name}: reconnect failed: ${(error as Error).message}`);
        return false;
      }
    },
    close: () => {
      for (const client of clients.values()) client.close();
      clients.clear();
    },
  };
}
