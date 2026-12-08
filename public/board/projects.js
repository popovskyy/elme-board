// Projects on one board: what each one is, which repos its tickets land in, how Done releases them.
// Shared by the API, the runner, the CLI and the page (scripts/sync-logic.mjs copies it to public/board).

/** A request without ?project= (old CLI, agents started before the switch, the runner) means Elme. */
export const DEFAULT_PROJECT = 'elme';
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const REPO_KEY_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Kinds carry behaviour, not only a label: `builder` is the agent that builds the ticket (fe / be),
 * null means a QA-only ticket (Elme's UX walkthroughs). The kind is also the ticket id prefix (FE-01).
 */
export const DEFAULT_KINDS = [
  { id: 'FE', builder: 'fe' },
  { id: 'BE', builder: 'be' },
  { id: 'UX', builder: null },
];
/** Agent roles a project can use. Marketing and SEO make sense for a shop front, not for every project. */
export const ALL_ROLES = ['fe', 'be', 'qa', 'idea', 'seo'];

const KIND_RE = /^[A-Z][A-Z0-9]{0,5}$/;
const PLANE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The builder of a kind (fe, be) or null for a QA-only kind. Unknown kinds fall back to Elme's rules. */
export function kindBuilder(project, kind) {
  const k = (project?.kinds?.length ? project.kinds : DEFAULT_KINDS).find((x) => x.id === kind);
  if (k) return k.builder ?? null;
  return kind === 'UX' ? null : kind === 'BE' ? 'be' : 'fe';
}
export const isQaOnly = (project, kind) => kindBuilder(project, kind) === null;

/** The repo a ticket works in: its own choice, else the project's default, else the first. */
export function repoOf(project, ticket) {
  const repos = project?.repos || [];
  return repos.find((r) => r.key === ticket?.repo) || repos.find((r) => r.key === project?.defaultRepo) || repos[0] || null;
}
/** The branch a ticket is cut from and merged into: the snapshot taken when it started, else its repo's base. */
export function baseOf(project, ticket) {
  return ticket?.baseBranch || repoOf(project, ticket)?.baseBranch || 'main';
}

/** Elme as it ran before projects existed: one repo in place, `production`, docker `elme_php`, push and staging from .env. */
export function elmeProject(env = {}) {
  const theme = 'app/design/frontend/Elme/default/web';
  return {
    id: 'elme',
    name: 'Elme',
    subtitle: 'Hyvä port roadmap',
    kinds: DEFAULT_KINDS,
    roles: ALL_ROLES,
    timezone: 'Europe/Kyiv',
    digestTitle: 'Elme Living',
    context: '',
    agentsDir: `${env.REPO_DIR || '/home/romanod/Documents/BartGroup/elme-hyva'}/.claude/agents`,
    kitSkills: [
      'elme-business', 'elme-product-data', 'elme-port-from-luma', 'elme-look-options', 'elme-qa',
      'hyva-alpine-component', 'hyva-create-module', 'hyva-tailwind-include-exclude', 'hyva-compile-tailwind-css',
      'hyva-render-media-image', 'hyva-playwright-test', 'hyva-exec-shell-cmd', 'hyva-theme-list',
      'emil-design-eng', 'review-animations', 'web-interface-guidelines',
    ],
    repos: [{
      key: 'elme',
      path: env.REPO_DIR || '/home/romanod/Documents/BartGroup/elme-hyva',
      // In place: docker mounts this very folder, so the agent's work must be there.
      mode: 'inplace',
      baseBranch: env.BASE_BRANCH || 'production',
      remote: env.BASE_REMOTE || 'origin',
      pushOnMerge: env.PUSH_ON_MERGE === '1',
      stagingBranch: env.STAGING_BRANCH || '',
      preflight: { dockerContainer: 'elme_php', composeUp: true },
      afterChange: ["docker exec -u magento elme_php bash -c 'rm -rf generated/code/* generated/metadata/* && bin/magento cache:flush >/dev/null'"],
      rebuildOnConflict: { file: `${theme}/css/styles.css`, cmd: 'npm run build', cwd: `${theme}/tailwind` },
      // Handoff notes stay where the Elme tickets in flight already have them.
      legacyHandoff: true,
    }],
    defaultRepo: 'elme',
    theme: { preset: 'sage', mark: 'E' },
    sort: 0,
  };
}

/** A blank project: one worktree repo, local merge only. */
export function blankProject(id, name) {
  return {
    id, name, subtitle: '', kinds: DEFAULT_KINDS, roles: ['fe', 'be', 'qa'], timezone: 'Europe/Kyiv', digestTitle: name,
    context: '', agentsDir: '', kitSkills: [], repos: [], defaultRepo: '', theme: { preset: 'slate', mark: (name || id).slice(0, 1).toUpperCase() }, sort: 100,
  };
}

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Cleans a project from the page or the API into the stored shape. Throws with a readable message.
 * Paths are checked by the server (lib/project-check.ts); this only checks the shape.
 */
export function normalizeProject(input, { id } = {}) {
  const p = input || {};
  const pid = id || str(p.id, 40);
  if (!PROJECT_ID_RE.test(pid)) throw new Error('Project id: lowercase letters, digits and dashes (price-board)');
  const name = str(p.name, 60);
  if (!name) throw new Error('Project name is required');
  const kinds = (Array.isArray(p.kinds) && p.kinds.length ? p.kinds : DEFAULT_KINDS).map((k) => {
    const kid = str(typeof k === 'string' ? k : k?.id, 6).toUpperCase();
    if (!KIND_RE.test(kid)) throw new Error(`Kind "${kid}": capital letters and digits, up to 6 (FE, BE, M2)`);
    const builder = typeof k === 'string' ? kindBuilder(null, kid) : (k.builder === 'fe' || k.builder === 'be' ? k.builder : null);
    return { id: kid, builder, ...(str(k?.label, 30) ? { label: str(k.label, 30) } : {}) };
  });
  if (new Set(kinds.map((k) => k.id)).size !== kinds.length) throw new Error('Kinds must differ');
  const roles = (Array.isArray(p.roles) ? p.roles : ['fe', 'be', 'qa']).filter((r) => ALL_ROLES.includes(r));
  for (const r of ['qa']) if (!roles.includes(r)) roles.push(r);
  const repos = (Array.isArray(p.repos) ? p.repos : []).map(normalizeRepo);
  if (new Set(repos.map((r) => r.key)).size !== repos.length) throw new Error('Repo keys must differ');
  const defaultRepo = repos.some((r) => r.key === p.defaultRepo) ? p.defaultRepo : repos[0]?.key || '';
  const t = p.theme || {};
  return {
    id: pid,
    name,
    subtitle: str(p.subtitle, 80),
    kinds,
    roles,
    timezone: str(p.timezone, 40) || 'Europe/Kyiv',
    digestTitle: str(p.digestTitle, 60) || name,
    context: str(p.context, 8000),
    agentsDir: str(p.agentsDir, 300),
    kitSkills: (Array.isArray(p.kitSkills) ? p.kitSkills : []).map((s) => str(s, 60)).filter(Boolean),
    repos,
    defaultRepo,
    theme: {
      preset: str(t.preset, 20) || 'slate',
      ...(/^#[0-9a-fA-F]{6}$/.test(t.accent || '') ? { accent: t.accent } : {}),
      mark: [...str(t.mark, 8)].slice(0, 2).join('') || name.slice(0, 1).toUpperCase(),
      ...(str(t.display, 60) ? { display: str(t.display, 60) } : {}),
    },
    sort: Number.isFinite(Number(p.sort)) ? Number(p.sort) : 100,
    // The Plane project its tickets are sent to (lib/plane.mjs). Null or a bad id unlinks it.
    ...(PLANE_ID_RE.test(p.plane?.projectId || '') ? { plane: { projectId: p.plane.projectId, name: str(p.plane.name, 80), identifier: str(p.plane.identifier, 12) } } : {}),
    ...(p.archived ? { archived: true } : {}),
  };
}

function normalizeRepo(r) {
  const key = str(r?.key, 40).toLowerCase();
  if (!REPO_KEY_RE.test(key)) throw new Error(`Repo key "${key}": lowercase letters, digits and dashes`);
  const path = str(r.path, 300);
  if (!path.startsWith('/')) throw new Error(`Repo ${key}: the path must be absolute`);
  const baseBranch = str(r.baseBranch, 100) || 'main';
  if (!/^[\w./-]+$/.test(baseBranch) || baseBranch.includes('..')) throw new Error(`Repo ${key}: bad base branch`);
  const stagingBranch = str(r.stagingBranch, 100);
  if (stagingBranch && (!/^[\w./-]+$/.test(stagingBranch) || stagingBranch.includes('..'))) throw new Error(`Repo ${key}: bad staging branch`);
  const pre = r.preflight || {};
  const out = {
    key, path,
    mode: r.mode === 'inplace' ? 'inplace' : 'worktree',
    baseBranch,
    remote: str(r.remote, 40) || 'origin',
    pushOnMerge: !!r.pushOnMerge,
    stagingBranch: r.pushOnMerge ? stagingBranch : '',
  };
  const container = str(pre.dockerContainer, 60);
  if (container) {
    if (!/^[\w.-]+$/.test(container)) throw new Error(`Repo ${key}: bad docker container name`);
    out.preflight = { dockerContainer: container, composeUp: !!pre.composeUp };
  }
  const after = (Array.isArray(r.afterChange) ? r.afterChange : []).map((c) => str(c, 500)).filter(Boolean);
  if (after.length) out.afterChange = after;
  if (r.rebuildOnConflict?.file && r.rebuildOnConflict?.cmd) {
    out.rebuildOnConflict = { file: str(r.rebuildOnConflict.file, 300), cmd: str(r.rebuildOnConflict.cmd, 300), ...(str(r.rebuildOnConflict.cwd, 300) ? { cwd: str(r.rebuildOnConflict.cwd, 300) } : {}) };
  }
  if (r.legacyHandoff) out.legacyHandoff = true;
  return out;
}

/** "board-<project>-<key>": every saved page preference belongs to one project. */
export const prefKey = (project, key) => `board-${project}-${key}`;
