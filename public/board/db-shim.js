// Gives the board page (written for the claude.ai artifact `db` capability) the same
// `window.claude.use('db')` surface, backed by this app's API with polling.
(() => {
  // The project this page shows: ?p=<id>, else the last one opened, else Elme. Every call below is scoped to it.
  const PID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  let pid = new URLSearchParams(location.search).get('p');
  try { pid ||= localStorage.getItem('board-last-project'); } catch {}
  if (!pid || !PID_RE.test(pid)) pid = 'elme';
  window.boardProjectId = pid;
  const scoped = (path) => `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(pid)}`;
  // 15s idle poll — was 5s and pulled full logs; that burned Neon’s 5 GB transfer quota.
  const POLL_MS = 15000;
  const api = async (path, opts = {}) => {
    const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) }, cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { code: res.status === 409 ? 'conflict' : res.status === 404 ? 'not_found' : 'unavailable', status: res.status });
    return body;
  };
  // Stop an agent run from the phone (no bearer token; Deployment Protection is the gate).
  // After a create: forget the change signature so the next poll brings the new ticket.
  window.boardRefresh = () => { last = ''; return poll(); };
  window.boardCreateTicket = (input) => api(scoped('/api/tickets'), { method: 'POST', body: JSON.stringify(input) });
  window.boardStats = () => api(scoped('/api/stats'));
  // Plane (the team's tracker): the projects the PC's key sees, and sending tickets (a title and a short description).
  window.boardPlaneProjects = () => api('/api/plane/projects');
  window.boardPlaneSend = (ids, opts = {}) => api(scoped('/api/plane/send'), { method: 'POST', body: JSON.stringify({ ids, ...opts }) });
  window.boardDigest = (date) => api(scoped(`/api/digest${date ? `?date=${encodeURIComponent(date)}` : ''}`));
  // Projects: the switcher lists them, the project dialog creates and edits them (repo paths are checked on the PC).
  window.boardProjects = () => api('/api/projects');
  window.boardCreateProject = (p) => api('/api/projects', { method: 'POST', body: JSON.stringify(p) });
  window.boardPatchProject = (id, patch, ifVersion) => api(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ patch, ifVersion }) });
  // Light switch: the page stores a wish, the PC runner applies it (see lib/lights.mjs). boardPoll = one quick meta refresh.
  window.boardSetLights = (want) => api('/api/lights', { method: 'POST', body: JSON.stringify({ want }) });
  window.boardPoll = () => poll();
  window.boardStopRun = (runId) => api(`/api/runs/${runId}`, { method: 'PATCH', body: JSON.stringify({ stopRequested: true }) });
  const snapOf = (map) => {
    const docs = Object.values(map || {}).map((d) => ({ id: d.id, exists: true, data: () => d, metadata: {} }));
    return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: {} };
  };

  // One shared poll of /api/board feeds every collection listener.
  const listeners = { tickets: new Set(), decisions: new Set() };
  let last = '', timer = null;
  async function poll() {
    if (document.hidden) return;
    try {
      // `since` = the server's change signature from the last poll: unchanged boards come back without tickets.
      const board = await api(scoped(`/api/board${last ? `?since=${encodeURIComponent(last)}` : ''}`));
      if (!board.unchanged) {
        last = board.sig || '';
        if (board.project) window.dispatchEvent(new CustomEvent('board:project', { detail: board.project }));
        listeners.tickets.forEach((fn) => fn(snapOf(board.tickets)));
        listeners.decisions.forEach((fn) => fn(snapOf(board.decisions)));
      }
      window.dispatchEvent(new CustomEvent('board:meta', { detail: { runnerStatus: board.runnerStatus, runs: board.runs, lights: board.lights, serverNow: board.serverNow } }));
    } catch (e) {
      // A project that was removed or mistyped in the link: go back to Elme instead of an empty page.
      if (e.code === 'not_found' && pid !== 'elme') {
        try { localStorage.removeItem('board-last-project'); } catch {}
        location.replace(`${location.pathname}?p=elme`);
      }
      /* else keep polling; the page shows the last good state */
    }
  }
  function ensurePolling() {
    if (timer) return;
    poll();
    timer = setInterval(poll, POLL_MS);
    document.addEventListener('visibilitychange', () => !document.hidden && poll());
  }

  function collection(name) {
    return {
      onSnapshot(next) {
        listeners[name]?.add(next);
        last = '';
        ensurePolling();
        return () => listeners[name]?.delete(next);
      },
    };
  }

  function doc(path) {
    const [col, id] = path.split('/');
    if (col === 'tickets') {
      return {
        update: async (patch) => { await api(scoped(`/api/tickets/${id}`), { method: 'PATCH', body: JSON.stringify({ patch }) }); last = ''; poll(); },
      };
    }
    if (col === 'decisions') {
      return {
        update: async (patch) => { await api(scoped(`/api/decisions/${id}`), { method: 'PATCH', body: JSON.stringify({ patch }) }); last = ''; poll(); },
      };
    }
    if (col === 'log') {
      const get = async () => {
        const d = await api(scoped(`/api/log/${id}`));
        return { id, exists: !!d.version, data: () => d, metadata: {} };
      };
      return {
        get,
        append: async (entry) => { await api(scoped(`/api/log/${id}`), { method: 'POST', body: JSON.stringify({ entry }) }); },
        set: async ({ entries }) => { await api(scoped(`/api/log/${id}`), { method: 'PUT', body: JSON.stringify({ entries }) }); },
        onSnapshot(next) {
          let prev = '';
          const tick = async () => { try { const s = await get(); const sig = JSON.stringify(s.data()); if (sig !== prev) { prev = sig; next(s); } } catch {} };
          tick();
          const t = setInterval(tick, POLL_MS);
          return () => clearInterval(t);
        },
      };
    }
    throw new TypeError(`Unsupported doc path: ${path}`);
  }

  const db = { collection, doc };
  const user = { can: async () => true, isOwner: () => true };
  window.claude = { use: async (name) => (name === 'db' ? db : name === 'user' ? user : null) };
})();
