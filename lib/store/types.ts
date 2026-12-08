export type Status = 'todo' | 'in_progress' | 'in_qa' | 'review' | 'done' | 'blocked';
export type Holder = 'fe' | 'be' | 'qa' | 'idea' | 'seo' | 'roman' | null;
export type Runner = 'claude' | 'cursor';

export type QaCheck = { state: 'passed' | 'failed' | 'not_checked'; by: string; at: number } | null;

export type Ticket = {
  id: string;
  title: string;
  /** One of the project's kinds (FE, BE, UX by default). Also the id prefix. */
  kind: string;
  /** Key of the repo in project.repos this ticket works in. Empty: the project's default repo. */
  repo?: string;
  /** The base branch when the ticket first started (repo.baseBranch then). Done merges into it. */
  baseBranch?: string;
  epic: string;
  order: number;
  wave?: number;
  waveName?: string;
  seq?: number;
  deps: string[];
  decisions: string[];
  extends: string[];
  scope: string;
  ref: string;
  qa: string[];
  status: Status;
  holder: Holder;
  waiting: boolean;
  runner?: Runner;
  prev: { status: Status; holder: Holder } | null;
  branch: string | null;
  builder?: 'fe' | 'be';
  qaVerdict: 'passed' | 'failed' | null;
  /** Marketing agent on a done ticket: ship = leave it, push = worth another design pass. */
  ideaVerdict?: 'ship' | 'push' | null;
  qaChecks: QaCheck[];
  updatedAt: number;
  version?: number;
  /** Set by Done when the ticket has a feature branch; the PC runner merges it into the base branch. */
  mergeRequested?: boolean;
  mergedAt?: number | null;
  mergeError?: string | null;
  /** Change log and Steps For QA for the team's tracker, written by the QA agent (board qa --changelog). */
  changelog?: string;
  /** The Plane work item this ticket was sent to (lib/plane.mjs). */
  plane?: { id: string; projectId: string; key: string; url: string; at: number; sent?: { name: string; description: string; title?: string; text?: string } } | null;
  /** Roman's choice on a branch conflict, read once by the PC runner. */
  resetBranch?: boolean;
  resolveConflict?: boolean;
  stashFirst?: boolean;
  skipChecks?: boolean;
  /** Hidden from every view and never queued. */
  archived?: boolean;
  /** "Run next": higher goes first in the PC queue (see queueCompare in lib/logic.mjs). */
  priority?: number;
  /** Branch facts the CLI records when the builder reports (board built). */
  changes?: { commits: string[]; stat: string; at: number } | null;
  /** Set when Roman exported the ticket to the QA team (board Export). */
  qaHandoffAt?: number | null;
};

export type Decision = {
  id: string;
  title: string;
  prod: string;
  options: string;
  status: 'open' | 'decided';
  chosen: string | null;
  affects: string;
  version?: number;
};

export type LogEntry = { at: number; who: string; kind: string; text: string; code?: string };
export type LogDoc = { entries: LogEntry[]; version?: number };

export type RunUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; turns: number; costUsd: number | null };

export type Run = {
  id: string;
  ticketId: string;
  runner: Runner;
  role: 'fe' | 'be' | 'qa' | 'idea' | 'seo';
  status: 'queued' | 'running' | 'done' | 'failed' | 'stopped';
  startedAt: number;
  endedAt?: number;
  /** The runner's last report while the run lives. */
  seenAt?: number;
  pid?: number;
  branch?: string | null;
  model?: string;
  exitCode?: number | null;
  /** The run stopped on the tool's usage limit. */
  limit?: boolean;
  /** Claude runs only, from the CLI's final result event. Cursor reports nothing. */
  usage?: RunUsage;
  lastLines: string[];
  stopRequested: boolean;
  version?: number;
};

/** A run without its output, for the Insights tab. */
export type RunStat = Pick<Run, 'id' | 'ticketId' | 'runner' | 'role' | 'status' | 'startedAt' | 'endedAt' | 'model' | 'usage'>;

/**
 * The runner heartbeat. One slot per project (the ticket it works on, or null). `busyWith` is the Elme slot,
 * kept for the page and runners from before projects. The usage limit is per account, so it is global and kept here:
 * it survives a runner restart.
 */
export type RunnerStatus = {
  lastSeenAt: number;
  host: string;
  busyWith: string | null;
  slots: Record<string, string | null>;
  limitedUntil: Partial<Record<Runner, number>>;
  /** Reports the runner could not deliver yet (board unreachable), waiting in its local queue. */
  pendingReports?: number;
  /** Runner stashes per project (`board:<project>:<ticket>`); the page warns above 5. */
  stashes?: Record<string, number>;
};

export type KindDef = { id: string; builder: 'fe' | 'be' | null; label?: string };

export type RepoConfig = {
  key: string;
  /** The working folder (inplace) or the repository the worktrees are made from (worktree). */
  path: string;
  /** inplace: agents work in `path` (Elme: docker mounts it). worktree: in ~/.board-worktrees/<project>/<key>. */
  mode: 'inplace' | 'worktree';
  baseBranch: string;
  remote?: string;
  pushOnMerge: boolean;
  stagingBranch?: string;
  preflight?: { dockerContainer?: string; composeUp?: boolean };
  /** Shell commands run in the work folder after a branch switch or a merge (Elme: clear Magento caches). */
  afterChange?: string[];
  /** A conflict in this built file alone is solved by running `cmd` (in `cwd` under the work folder). */
  rebuildOnConflict?: { file: string; cmd: string; cwd?: string };
  /** Elme: handoff notes stay in .roadmap/handoff as before projects. */
  legacyHandoff?: boolean;
};

export type ProjectTheme = { preset: string; accent?: string; mark: string; display?: string };

export type Project = {
  id: string;
  name: string;
  subtitle: string;
  kinds: KindDef[];
  /** Agent roles this project uses (fe, be, qa, idea, seo). */
  roles: string[];
  timezone: string;
  digestTitle: string;
  /** Stack and rules, put into every agent prompt. */
  context: string;
  /** Folder with role files (fe-engineer.md …). Empty: the board's own roles in agents/. */
  agentsDir: string;
  kitSkills: string[];
  repos: RepoConfig[];
  defaultRepo: string;
  theme: ProjectTheme;
  sort: number;
  archived?: boolean;
  /** The Plane project its tickets are sent to (lib/plane.mjs). */
  plane?: { projectId: string; name?: string; identifier?: string };
  version?: number;
};

/** The light switch (HyperHDR strip on the PC): the page's wish and what the runner reports. See lib/lights.mjs. */
export type Lights = { want: boolean | null; wantAt: number; actual: boolean | null; actualAt: number; appliedAt: number; error: string | null };

export type Board = {
  project?: Project;
  tickets: Record<string, Ticket>;
  decisions: Record<string, Decision>;
  log: Record<string, LogDoc>;
  runs: Record<string, Run>;
  runnerStatus: RunnerStatus | null;
  lights?: Lights;
};

export class ConflictError extends Error {
  constructor(public current: number) {
    super(`Version conflict: current version is ${current}`);
  }
}

export class NotFoundError extends Error {}

/** Everything that is shared across projects: the project list, the runner heartbeat, the light switch, runs by id. */
export interface Store {
  listProjects(): Promise<Project[]>;
  getProject(id: string): Promise<Project | null>;
  createProject(p: Project): Promise<Project>;
  patchProject(id: string, patch: Partial<Project>, ifVersion?: number): Promise<Project>;
  /** One project's tickets, decisions, logs and runs. */
  project(id: string): ProjectStore;
  heartbeat(status: RunnerStatus): Promise<void>;
  getRunnerStatus(): Promise<RunnerStatus | null>;
  /** Run ids are UUIDs, unique across projects: the Stop button and the runner address a run by id alone. */
  getRun(id: string): Promise<(Run & { projectId: string }) | null>;
  patchRun(id: string, patch: Partial<Run>): Promise<Run>;
  /** The light switch: one small row, read by the runner every few seconds. */
  getLights(): Promise<Lights>;
  /** Merges only the given fields, so the page's wish and the runner's report never overwrite each other. */
  patchLights(patch: Partial<Lights>): Promise<Lights>;
}

/** One project's data. Every query is scoped to the project: FE-01 in two projects are two tickets. */
export interface ProjectStore {
  readonly projectId: string;
  /** Full board including every ticket_log — avoid on the poll. */
  read(): Promise<Board>;
  /** Poll payload: tickets + decisions + runner + recent runs (lastLines truncated). Logs stay on GET /api/log/:id. */
  readLight(): Promise<Omit<Board, 'log'> & { log?: undefined }>;
  patchTicket(id: string, patch: Partial<Ticket>, ifVersion?: number): Promise<Ticket>;
  patchDecision(id: string, patch: Partial<Decision>, ifVersion?: number): Promise<Decision>;
  getLog(id: string): Promise<LogDoc | null>;
  setLog(id: string, doc: LogDoc, ifVersion?: number): Promise<LogDoc>;
  putRun(run: Run): Promise<Run>;
  getTicket(id: string): Promise<Ticket | null>;
  waitingTickets(runner: Runner): Promise<Ticket[]>;
  mergeTickets(): Promise<Ticket[]>;
  /** Changes whenever a ticket, a decision or the project itself is written; lets the page skip unchanged polls. */
  boardSig(): Promise<string>;
  /** Active and recently ended runs of this project plus the runner heartbeat and the light. */
  readRuntime(): Promise<Pick<Board, 'runs' | 'runnerStatus' | 'lights'>>;
  /** Log entries written in [from, to) (ms), per ticket, oldest first. For the daily update. */
  logsBetween(from: number, to: number): Promise<Record<string, LogEntry[]>>;
  /** New ticket; the id is the next free number for its kind in this project (FE-60, BE-01, …). */
  createTicket(input: NewTicket): Promise<Ticket>;
  /** Runs started after `since` (ms), newest first, without output lines. */
  runStats(since: number): Promise<RunStat[]>;
}

export type NewTicket = Pick<Ticket, 'title' | 'kind' | 'scope' | 'ref' | 'qa' | 'deps'> & {
  epic: string; wave?: number; waveName?: string; runner?: Runner; repo?: string;
};

/** Fills the fields every ticket carries. `seq` puts it last in its wave. */
export function buildTicket(id: string, input: NewTicket, seq: number, order: number): Ticket {
  return {
    id, title: input.title.trim(), kind: input.kind, epic: input.epic, order, seq,
    wave: input.wave, waveName: input.waveName,
    deps: input.deps || [], decisions: [], extends: [],
    scope: input.scope || '', ref: input.ref || '', qa: input.qa || [],
    status: 'todo', holder: null, waiting: false, prev: null, branch: null,
    qaVerdict: null, qaChecks: (input.qa || []).map(() => null), updatedAt: Date.now(), runner: input.runner || 'claude',
    ...(input.repo ? { repo: input.repo } : {}),
  };
}

export function nextId(kind: string, ids: string[]): string {
  const n = ids.filter((i) => i.startsWith(`${kind}-`)).map((i) => Number(i.split('-')[1]) || 0);
  return `${kind}-${String((n.length ? Math.max(...n) : 0) + 1).padStart(2, '0')}`;
}

/** A RunnerStatus from any writer: runners from before projects send only busyWith (the Elme slot). */
export function normalizeRunnerStatus(raw: Partial<RunnerStatus> & { lastSeenAt: number; host: string }): RunnerStatus {
  const slots: Record<string, string | null> = { ...(raw.slots || {}) };
  if (!raw.slots && raw.busyWith !== undefined) slots.elme = raw.busyWith ?? null;
  return {
    lastSeenAt: raw.lastSeenAt, host: raw.host,
    busyWith: slots.elme ?? null,
    slots,
    limitedUntil: raw.limitedUntil || {},
    ...(raw.pendingReports ? { pendingReports: raw.pendingReports } : {}),
    ...(raw.stashes && Object.keys(raw.stashes).length ? { stashes: raw.stashes } : {}),
  };
}
