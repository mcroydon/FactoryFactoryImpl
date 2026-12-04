# Bonus Chapter 09 — Linear + Docker Sandbox + Multi-Turn MCP Tool Loop

Brings together three production patterns from OpenAI Symphony and Stripe Minions:

- **Backlog (`plugin: linear`):** Polls Linear issues via GraphQL (`LINEAR_API_KEY`), transitions workflow states, posts status comments, and creates sub-issues/regressions.
- **Sandbox (`plugin: docker`):** Mounts each isolated `git worktree` into an ephemeral container (`--network none`) so agent-executed commands and CI tests cannot touch host credentials or the network.
- **Multi-turn MCP coding loop (`agent_loop: tool-loop` + `mcp_servers`):** Gives the LLM built-in sandboxed tools (`list_files`, `read_file`, `write_file`, `run_command`) plus dynamically discovered tools from real stdio MCP servers (including the runnable `./mcp/conventions-server.mjs` bundled here).

## Preflight & Run

```bash
export LINEAR_API_KEY="lin_api_..."
export ANTHROPIC_API_KEY="sk-ant-..."
export OPENAI_API_KEY="sk-..."

npm run ffimpl -- doctor examples/09-linear-docker-mcp
npm run ffimpl -- plan   examples/09-linear-docker-mcp
npm run ffimpl -- tick   examples/09-linear-docker-mcp
```
