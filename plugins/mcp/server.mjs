// MCP client plugin: runs the MCP servers you enable and lets the panel list and call their tools.
//
// Trust: this plugin starts child processes on this machine with your permissions. Servers run only
// when you press Start, never on load. Environment values are stored in the plugin's 0600 config and
// are never sent back to the browser (only their names are).

import {McpServerProcess} from './client.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ARGS = 30;
const MAX_ENV = 30;

export default function register(api) {
  const running = new Map(); // id -> McpServerProcess
  const logLine = (message) => api.log(message);

  const servers = () => {
    const config = api.config.get() || {};
    return config.servers && typeof config.servers === 'object' ? config.servers : {};
  };

  const saveServers = (next) => api.config.set({servers: next});

  function publicServer(record) {
    const live = running.get(record.id);
    return {
      id: record.id,
      name: record.name || record.id,
      command: record.command,
      args: record.args || [],
      envKeys: Object.keys(record.env || {}),
      enabled: record.enabled !== false,
      status: live ? live.status() : {id: record.id, state: 'stopped', error: null, tools: []},
    };
  }

  function validate(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Expected a JSON object.';
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!ID_RE.test(id)) return 'id must be 1–40 lowercase letters, digits or dashes.';
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command || command.length > 300) return 'command is required (for example: npx or node).';
    if (input.args !== undefined && (!Array.isArray(input.args) || input.args.length > MAX_ARGS || input.args.some((a) => typeof a !== 'string' || a.length > 500))) {
      return `args must be up to ${MAX_ARGS} strings.`;
    }
    if (input.env !== undefined) {
      const entries = input.env && typeof input.env === 'object' && !Array.isArray(input.env) ? Object.entries(input.env) : null;
      if (!entries || entries.length > MAX_ENV || entries.some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || typeof v !== 'string' || v.length > 2000)) {
        return `env must be up to ${MAX_ENV} NAME: "value" pairs.`;
      }
    }
    return null;
  }

  api.route('GET', 'status', async (ctx) => {
    const list = Object.entries(servers()).map(([id, record]) => publicServer({id, ...record}));
    return ctx.json(200, {servers: list});
  });

  api.route('POST', 'servers', async (ctx) => {
    const input = await ctx.body();
    const problem = validate(input);
    if (problem) return ctx.json(400, {error: problem});
    const next = {...servers()};
    const previous = next[input.id];
    const existing = running.get(input.id);
    // Leaving env out keeps the stored values, so editing a server never wipes its secrets.
    const env = input.env !== undefined ? input.env : previous?.env || {};
    const args = input.args || [];
    const command = input.command.trim();
    // Changing what runs would leave a stale process; stop it so the next Start uses the new settings.
    if (existing && previous && (previous.command !== command || JSON.stringify(previous.args || []) !== JSON.stringify(args) || JSON.stringify(previous.env || {}) !== JSON.stringify(env))) {
      existing.stop();
      running.delete(input.id);
    }
    next[input.id] = {
      name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 60) : input.id,
      command,
      args,
      env,
      enabled: input.enabled !== false,
    };
    saveServers(next);
    return ctx.json(200, {server: publicServer({id: input.id, ...next[input.id]})});
  });

  api.route('POST', 'servers/remove', async (ctx) => {
    const body = await ctx.body();
    const id = typeof body?.id === 'string' ? body.id : '';
    const next = {...servers()};
    if (!next[id]) return ctx.json(404, {error: 'No such server.'});
    running.get(id)?.stop();
    running.delete(id);
    delete next[id];
    saveServers(next);
    return ctx.json(200, {ok: true});
  });

  api.route('POST', 'servers/start', async (ctx) => {
    const body = await ctx.body();
    const id = typeof body?.id === 'string' ? body.id : '';
    const record = servers()[id];
    if (!record) return ctx.json(404, {error: 'No such server.'});
    if (running.get(id)?.state === 'running') return ctx.json(200, {server: publicServer({id, ...record})});
    const proc = new McpServerProcess({id, command: record.command, args: record.args, env: record.env, log: logLine});
    running.set(id, proc);
    try {
      await proc.start();
      logLine(`mcp: ${id} started (${proc.tools.length} tools)`);
      return ctx.json(200, {server: publicServer({id, ...record})});
    } catch (error) {
      running.delete(id);
      return ctx.json(502, {error: `Could not start ${id}: ${error.message}`});
    }
  });

  api.route('POST', 'servers/stop', async (ctx) => {
    const body = await ctx.body();
    const id = typeof body?.id === 'string' ? body.id : '';
    running.get(id)?.stop();
    running.delete(id);
    const record = servers()[id];
    if (!record) return ctx.json(404, {error: 'No such server.'});
    return ctx.json(200, {server: publicServer({id, ...record})});
  });

  api.route('POST', 'call', async (ctx) => {
    const body = await ctx.body();
    const id = typeof body?.server === 'string' ? body.server : '';
    const tool = typeof body?.tool === 'string' ? body.tool : '';
    const args = body?.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? body.arguments : {};
    const proc = running.get(id);
    if (!proc || proc.state !== 'running') return ctx.json(409, {error: 'Start the server first.'});
    if (!proc.tools.some((t) => t.name === tool)) return ctx.json(404, {error: 'That tool is not listed by the server.'});
    try {
      const result = await proc.callTool(tool, args);
      return ctx.json(200, {result});
    } catch (error) {
      return ctx.json(502, {error: error.message});
    }
  });
}
