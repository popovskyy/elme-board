// One way, board → Plane (the team's tracker at plane.bartgroup.systems). Roman picks the tickets; each becomes a
// work item in the Plane project linked in the board project's settings. Sending again updates the same item:
// it is found by the ticket's saved Plane id, else by external_source/external_id (Plane keeps those unique).
// Only a title and a description go: no labels, states or checklists. Nothing comes back from Plane. The description
// is the QA handover the bart-qa changelog uses: Dev Branch, Change log, Steps For QA.
//
// Server only (the API key stays on the PC): PLANE_API_KEY, PLANE_URL (default https://plane.bartgroup.systems),
// PLANE_WORKSPACE (default bartgroup).

export const EXTERNAL_SOURCE = 'board';
export const externalId = (projectId, ticketId) => `${projectId}:${ticketId}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isPlaneId = (s) => UUID_RE.test(String(s || ''));

export function planeConfig(env = process.env) {
  return {
    url: (env.PLANE_URL || 'https://plane.bartgroup.systems').replace(/\/$/, ''),
    workspace: env.PLANE_WORKSPACE || 'bartgroup',
    key: env.PLANE_API_KEY || '',
  };
}

// ---------- mapping (pure) ----------

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const inline = (s) => esc(s)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');

/** The board's light markdown (paragraphs, - / 1. lists, `code`, **bold**, links, ``` blocks) as Plane's HTML. */
export function mdToHtml(text) {
  const out = [];
  let list = null; // 'ul' | 'ol'
  let para = [];
  let code = null;
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };
  const closeList = () => { if (list) out.push(`</${list}>`); list = null; };
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    if (code !== null) {
      if (/^```/.test(raw.trim())) { out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); code = null; } else code.push(raw);
      continue;
    }
    const line = raw.trimEnd();
    if (/^```/.test(line.trim())) { flushPara(); closeList(); code = []; continue; }
    const item = line.match(/^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/);
    if (item) {
      flushPara();
      const kind = item[1] ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li><p>${inline(item[3])}</p></li>`);
      continue;
    }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) { flushPara(); closeList(); out.push(`<h3>${inline(h[1])}</h3>`); continue; }
    closeList();
    para.push(line);
  }
  if (code !== null) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  flushPara();
  closeList();
  return out.join('');
}

/**
 * A short description from the ticket: the first paragraph of its scope (else its ref), cut at a sentence end
 * under `max` characters. The board's scope is written for agents; the team only needs to know what it is.
 */
export function shortText(ticket, max = 400) {
  const src = String(ticket.scope || ticket.ref || '').replace(/\r/g, '').trim();
  const para = src.split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ').replace(/^[-*•]\s+/, '').trim();
  if (para.length <= max) return para;
  const cut = para.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > max * 0.4 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max).trim()}…`;
}

/**
 * The description a ticket goes to Plane with, shaped like the bart-qa changelog:
 *
 *   Dev Branch: fe-07-sticky-cart
 *
 *   Change log
 *   - <what changed>
 *
 *   Steps For QA
 *   1) <where>: <action>. Expected: <result>.
 *
 * The QA agent writes Change log and Steps For QA after it checks the ticket (ticket.changelog); until then they come
 * from the ticket itself: the short scope, and the QA items as steps. A part with nothing in it is left out.
 */
export function qaBlock(ticket) {
  const parts = [];
  const branch = String(ticket.branch || '').trim();
  if (branch) parts.push(`Dev Branch: ${branch}`);
  const written = String(ticket.changelog || '').replace(/\r/g, '').trim();
  if (written) {
    parts.push(written);
  } else {
    const text = shortText(ticket);
    if (text) parts.push(`Change log\n- ${text}`);
    const steps = (ticket.qa || []).map((q) => String(q || '').replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
    if (steps.length) parts.push(`Steps For QA\n${steps.map((q, i) => `${i + 1}) ${q}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * The title and description a ticket goes to Plane with: what was typed now; else, while the ticket's own title and
 * QA block are as they were at the last send, what was sent then (a hand-written description is kept); else the
 * ticket's title and QA block. `basis` is what the board had, so the next send can tell what changed.
 */
export function planeText(ticket, edit = {}) {
  const sent = ticket.plane?.sent || {};
  const title = String(ticket.title || ticket.id);
  const text = qaBlock(ticket);
  const name = edit.name ?? (sent.name !== undefined && sent.title === title ? sent.name : title);
  const description = edit.description ?? (sent.description !== undefined && sent.text === text ? sent.description : text);
  return {
    name: String(name).trim().slice(0, 255) || ticket.id,
    description: String(description).trim(),
    basis: { title, text },
  };
}

/** The work item for a ticket: a title and the QA block, nothing else. `edit` overrides either. */
export function planeItem(ticket, project, edit = {}) {
  const { name, description: text } = planeText(ticket, edit);
  return {
    name,
    description_html: text ? mdToHtml(text) : '<p></p>',
    external_source: EXTERNAL_SOURCE,
    external_id: externalId(project?.id || 'elme', ticket.id),
  };
}

export const browseUrl = (cfg, identifier, seq) => `${cfg.url}/${cfg.workspace}/browse/${identifier}-${seq}/`;

// ---------- client ----------

/** Plane REST v1 for one workspace. `fetch` is injectable for tests. Waits and retries on 429 (60 requests a minute). */
export function planeClient(cfg, { fetch: f = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!cfg.key) throw new Error('PLANE_API_KEY is not set on the PC (.env.web)');
  const base = `${cfg.url}/api/v1/workspaces/${cfg.workspace}`;
  async function call(method, path, body) {
    for (let attempt = 1; ; attempt++) {
      const res = await f(base + path, {
        method,
        headers: { 'x-api-key': cfg.key, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 429 && attempt < 4) {
        const reset = Number(res.headers.get?.('x-ratelimit-reset')) || 0;
        const wait = reset > 1e9 ? Math.max(1000, reset * 1000 - Date.now()) : 20_000;
        await sleep(Math.min(wait, 65_000));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(`Plane ${method} ${path.split('?')[0]}: ${res.status} ${data.error || data.detail || JSON.stringify(data).slice(0, 200)}`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }
  }
  const all = async (path) => {
    const d = await call('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100`);
    return Array.isArray(d) ? d : d.results || [];
  };
  return {
    call,
    projects: () => all('/projects/'),
    project: (id) => call('GET', `/projects/${id}/`),
    getItem: (pid, id) => call('GET', `/projects/${pid}/work-items/${id}/`),
    createItem: (pid, body) => call('POST', `/projects/${pid}/work-items/`, body),
    updateItem: (pid, id, body) => call('PATCH', `/projects/${pid}/work-items/${id}/`, body),
  };
}

/**
 * Sends tickets to one Plane project, one after another: title and QA block only (Plane's own defaults for
 * the rest; an update leaves the item's state, labels and assignees as the team set them).
 * `edits` maps a ticket id to {name, description} typed on the page. Returns one result per ticket:
 * { ticketId, action: 'create'|'update'|'unchanged', name, description, plane?: {id, projectId, key, url, at, sent}, error? }.
 * dryRun: reads Plane and says what it would do, writes nothing.
 */
export async function sendToPlane(client, cfg, { planeProjectId, project, tickets, edits = {}, dryRun = false, now = Date.now }) {
  if (!isPlaneId(planeProjectId)) throw new Error('This project is not linked to a Plane project yet (project settings → Plane).');
  const pp = await client.project(planeProjectId);
  const out = [];
  for (const t of tickets) {
    const text = planeText(t, edits[t.id] || {});
    const item = planeItem(t, project, edits[t.id] || {});
    const r = { ticketId: t.id, name: text.name, description: text.description };
    const sent = t.plane?.sent;
    try {
      // The saved item, if it is still there and in this Plane project.
      let existing = null;
      if (isPlaneId(t.plane?.id) && t.plane.projectId === planeProjectId) {
        existing = await client.getItem(planeProjectId, t.plane.id).catch((e) => { if (e.status === 404) return null; throw e; });
      }
      r.action = existing ? 'update' : 'create';
      if (dryRun) { out.push(r); continue; }
      let saved;
      if (existing) {
        // Only what changed since the last send: the team may have edited the item in Plane meanwhile.
        const patch = {};
        if (!sent || sent.name !== text.name) patch.name = item.name;
        if (!sent || sent.description !== text.description) patch.description_html = item.description_html;
        if (!Object.keys(patch).length) r.action = 'unchanged';
        saved = Object.keys(patch).length ? await client.updateItem(planeProjectId, existing.id, patch) : existing;
      } else {
        try {
          saved = await client.createItem(planeProjectId, item);
        } catch (e) {
          // Sent before, but the board lost the id (or another copy of the board sent it): update that one.
          const dup = e.status === 409 && (e.data?.id || e.data?.issue_id);
          if (!dup) throw e;
          r.action = 'update';
          saved = await client.updateItem(planeProjectId, dup, item);
        }
      }
      r.plane = { id: saved.id, projectId: planeProjectId, key: `${pp.identifier}-${saved.sequence_id}`, url: browseUrl(cfg, pp.identifier, saved.sequence_id), at: now(), sent: { name: text.name, description: text.description, ...text.basis } };
    } catch (e) {
      r.error = String(e.message || e).slice(0, 300);
    }
    out.push(r);
  }
  return out;
}
