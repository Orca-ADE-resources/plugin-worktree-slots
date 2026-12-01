// Which Orca workspace and chat each Claude Code session is, so the panel names a session the way Orca's
// sidebar does ("Leaderboard", then the chat "Leaderboard tiếp nối handoff…") instead of by the name
// Claude Code's registry derives from the folder. Orca's `agents.list` gives, per workspace, each agent's
// terminal, title, state and session id; for Claude Code that id is Claude's own session id (Orca learns it
// from its agent hooks), the same `sessionId` the registry file holds.
import { isInside, normalizePath } from './paths.mjs';

const AGENTS_TTL_MS = 10_000;
const LOCAL_HOST = 'local';
const CLAUDE = 'claude';
// Refusals that hold for every workspace: asking the others would be refused the same way.
const BLOCKING_CODES = new Set(['capability_denied', 'consent_required', 'unknown_method', 'not_permitted']);

export function createAgents(host, { now = Date.now } = {}) {
  let rows = [];
  let askedKey = '';
  let askedAt = 0;
  let error = null;

  // The agents of every local workspace a live session works in (its folder inside the workspace's).
  async function list(workspaces, sessions) {
    const asked = workspaces.filter((ws) => isLocal(ws) && sessions.some((s) => typeof ws.path === 'string' && isInside(s.cwd, ws.path)));
    const key = asked.map((ws) => ws.id).sort().join('\n');
    if (key === askedKey && now() - askedAt < AGENTS_TTL_MS) {
      return rows;
    }

    if (typeof host.has === 'function' && !host.has('agents.list')) {
      rows = [];
      error = 'unknown_method: agents.list';
    } else {
      ({ rows, error } = await askEach(host, asked));
    }

    askedKey = key;
    askedAt = now();
    return rows;
  }

  return { list, lastError: () => error };
}

async function askEach(host, workspaces) {
  const found = [];
  let error = null;
  for (const ws of workspaces) {
    try {
      const answer = await host.call('agents.list', { workspaceId: ws.id });
      for (const agent of Array.isArray(answer?.agents) ? answer.agents : []) {
        found.push({ ...agent, workspaceId: ws.id });
      }
    } catch (err) {
      error = `${err.code ?? 'error'}: ${err.message}`;
      if (BLOCKING_CODES.has(err.code)) {
        return { rows: [], error };
      }
    }
  }

  return { rows: found, error };
}

// sessionId → the Orca workspace and chat that session is, for each session Orca runs:
//   { workspaceId, name, project, title, terminalId, state }
// A session matches the agent with its session id. An agent Orca has not learned the id of yet pairs with
// the one session in its workspace's folder no agent claims. When Orca gave no agents at all (not allowed,
// an older Orca), a session takes the workspace at its folder when exactly one is there, with no chat.
export function describeOrca(sessions, workspaces, agents, { hasAgents = true } = {}) {
  const byId = new Map(workspaces.map((ws) => [ws.id, ws]));
  const named = new Map();
  const claimed = new Set();
  const nameOf = (session, agent) => {
    const ws = byId.get(agent.workspaceId);
    named.set(session.sessionId, {
      workspaceId: agent.workspaceId,
      name: ws?.name ?? '',
      project: ws?.project ?? null,
      title: agent.title || null,
      terminalId: agent.terminalId ?? null,
      state: agent.state ?? null,
    });
    claimed.add(agent);
  };

  for (const session of sessions) {
    const agent = agents.find((one) => one.sessionId && one.sessionId === session.sessionId);
    if (agent) {
      nameOf(session, agent);
    }
  }

  for (const ws of workspaces) {
    const waiting = agents.filter((a) => a.workspaceId === ws.id && !a.sessionId && !claimed.has(a) && (a.agent ?? CLAUDE) === CLAUDE);
    const unnamed = sessions.filter((s) => !named.has(s.sessionId) && sameFolder(s.cwd, ws.path));
    if (waiting.length === 1 && unnamed.length === 1) {
      nameOf(unnamed[0], waiting[0]);
    }
  }

  if (!hasAgents) {
    for (const session of sessions) {
      const here = workspaces.filter((ws) => isLocal(ws) && sameFolder(session.cwd, ws.path));
      if (!named.has(session.sessionId) && here.length === 1) {
        named.set(session.sessionId, { workspaceId: here[0].id, name: here[0].name ?? '', project: here[0].project ?? null, title: null, terminalId: null, state: null });
      }
    }
  }

  return named;
}

function isLocal(ws) {
  return ws.hostId === null || ws.hostId === undefined || ws.hostId === LOCAL_HOST;
}

function sameFolder(a, b) {
  return typeof a === 'string' && typeof b === 'string' && normalizePath(a) === normalizePath(b);
}
