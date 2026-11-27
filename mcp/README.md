# TheChambers as an MCP server

`thechambers-mcp.mjs` lets any MCP client (Claude Desktop, Claude Code, and others) use a running
TheChambers server as tools. It has no dependencies and talks to the server's normal HTTP API, so
the same password, workspaces and read-only default apply.

Start TheChambers first, then register the bridge in your client:

```json
{
  "mcpServers": {
    "thechambers": {
      "command": "node",
      "args": ["/absolute/path/to/TheChambers/mcp/thechambers-mcp.mjs"],
      "env": {"THECHAMBERS_BASE": "http://127.0.0.1:3002"}
    }
  }
}
```

The bridge reads the password from `~/.config/thechambers/ui-password.txt`, or from
`THECHAMBERS_PASSWORD` if set.

## Tools

| Tool | What it does |
| --- | --- |
| `thechambers_state` | Provider, workspaces, running conversations |
| `thechambers_list_sessions` | Agent sessions on disk, optionally for one workspace |
| `thechambers_list_conversations` | Conversations that exist in TheChambers |
| `thechambers_resume_session` | Open a session as a conversation and return its `conversationId` |
| `thechambers_ask` | Send a message and return the reply; continues a conversation when `conversationId` is given |
| `thechambers_stop` | Stop a running turn |
| `thechambers_get_conversation` | Read a conversation and its transcript |
| `thechambers_usage` | Token and cost usage for the last N days |

`thechambers_ask` runs in `read-only` mode unless `mode` is set to `plan`, `accept` or `full`.
Only set a write-capable mode when the MCP client is one you trust with the workspace.

## Checks

```sh
node --check mcp/thechambers-mcp.mjs
```

Smoke test against a running server (no agent turn, so no credit is used):

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"thechambers_state","arguments":{}}}' \
  | node mcp/thechambers-mcp.mjs
```
