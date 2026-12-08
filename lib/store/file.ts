import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  buildTicket, NewTicket, nextId, normalizeRunnerStatus,
  Board, ConflictError, Decision, LogDoc, LogEntry, Lights, NotFoundError, Project, ProjectStore, Run, RunnerStatus, RunStat, Store, Ticket,
} from './types';
import { emptyLights } from '../lights.mjs';
import { DEFAULT_PROJECT, elmeProject } from '../projects.mjs';

type Data = { tickets: Record<string, Ticket>; decisions: Record<string, Decision>; log: Record<string, LogDoc>; runs: Record<string, Run> };
type FileBoard = { projects: Record<string, Project>; data: Record<string, Data>; runnerStatus: RunnerStatus | null; lights: Lights };

const emptyData = (): Data => ({ tickets: {}, decisions: {}, log: {}, runs: {} });

// Local JSON store: one file, atomic writes (tmp + rename), one write at a time. Only for local development.
// A file from before projects (tickets at the top level) is read as Elme's and written back in the new shape.
export class FileStore implements Store {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private file: string) {}

  async load(): Promise<FileBoard> {
    let raw: Record<string, unknown> = {};
    try { raw = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const b: FileBoard = {
      projects: (raw.projects as FileBoard['projects']) || {},
      data: (raw.data as FileBoard['data']) || {},
      runnerStatus: (raw.runnerStatus as RunnerStatus) || null,
      lights: { ...emptyLights(), ...(raw.lights as Lights) },
    };
    if (raw.tickets || raw.decisions || raw.log || raw.runs) {
      b.data[DEFAULT_PROJECT] = { ...emptyData(), ...(raw as Partial<Data>), ...b.data[DEFAULT_PROJECT] } as Data;
    }
    if (!b.projects[DEFAULT_PROJECT]) b.projects[DEFAULT_PROJECT] = { ...elmeProject(process.env), version: 1 } as Project;
    return b;
  }

  write<T>(fn: (b: FileBoard) => T): Promise<T> {
    const job = this.queue.then(async () => {
      const board = await this.load();
      const result = fn(board);
      const tmp = `${this.file}.tmp`;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(board, null, 1));
      await fs.rename(tmp, this.file);
      return result;
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  project(id: string): ProjectStore { return new FileProjectStore(this, id); }

  async listProjects() {
    return Object.values((await this.load()).projects).sort((a, b) => (a.sort ?? 100) - (b.sort ?? 100) || a.id.localeCompare(b.id));
  }
  async getProject(id: string) { return (await this.load()).projects[id] ?? null; }
  createProject(p: Project) {
    return this.write((b) => {
      if (b.projects[p.id]) throw new ConflictError(b.projects[p.id].version ?? 1);
      b.projects[p.id] = { ...p, version: 1 };
      return b.projects[p.id];
    });
  }
  patchProject(id: string, patch: Partial<Project>, ifVersion?: number) {
    return this.write((b) => {
      const p = b.projects[id];
      if (!p) throw new NotFoundError(`No project ${id}`);
      const v = p.version ?? 1;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      b.projects[id] = { ...p, ...patch, id, version: v + 1 };
      return b.projects[id];
    });
  }

  heartbeat(status: RunnerStatus) { return this.write((b) => { b.runnerStatus = normalizeRunnerStatus(status); }); }
  async getRunnerStatus() { const s = (await this.load()).runnerStatus; return s ? normalizeRunnerStatus(s) : null; }

  async getRun(id: string) {
    const b = await this.load();
    for (const [projectId, d] of Object.entries(b.data)) if (d.runs?.[id]) return { ...d.runs[id], projectId };
    return null;
  }
  patchRun(id: string, patch: Partial<Run>) {
    return this.write((b) => {
      for (const d of Object.values(b.data)) {
        const r = d.runs?.[id];
        if (r) { d.runs[id] = { ...r, ...patch, id, version: (r.version ?? 1) + 1 }; return d.runs[id]; }
      }
      throw new NotFoundError(`No run ${id}`);
    });
  }

  async getLights(): Promise<Lights> { return (await this.load()).lights; }
  patchLights(patch: Partial<Lights>) {
    return this.write((b) => { b.lights = { ...emptyLights(), ...b.lights, ...patch }; return b.lights; });
  }
}

class FileProjectStore implements ProjectStore {
  constructor(private s: FileStore, readonly projectId: string) {}

  private async data(): Promise<{ d: Data; b: FileBoard }> {
    const b = await this.s.load();
    return { d: { ...emptyData(), ...b.data[this.projectId] }, b };
  }
  private write<T>(fn: (d: Data) => T): Promise<T> {
    return this.s.write((b) => {
      b.data[this.projectId] = { ...emptyData(), ...b.data[this.projectId] };
      return fn(b.data[this.projectId]);
    });
  }

  async read(): Promise<Board> {
    const { d, b } = await this.data();
    return { ...d, runnerStatus: b.runnerStatus ? normalizeRunnerStatus(b.runnerStatus) : null, lights: b.lights, project: b.projects[this.projectId] };
  }

  async readLight(): Promise<Omit<Board, 'log'> & { log?: undefined }> {
    const { log: _log, runs, ...rest } = await this.read();
    const light: Record<string, Run> = {};
    for (const [id, run] of Object.entries(runs || {})) light[id] = { ...run, lastLines: (run.lastLines || []).slice(-20) };
    return { ...rest, runs: light };
  }

  async readRuntime() {
    const light = await this.readLight();
    return { runs: light.runs, runnerStatus: light.runnerStatus, lights: light.lights };
  }

  patchTicket(id: string, patch: Partial<Ticket>, ifVersion?: number) {
    return this.write((d) => {
      const t = d.tickets[id];
      if (!t) throw new NotFoundError(`No ticket ${id}`);
      const v = t.version ?? 1;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      d.tickets[id] = { ...t, ...patch, id, version: v + 1 };
      return d.tickets[id];
    });
  }

  patchDecision(id: string, patch: Partial<Decision>, ifVersion?: number) {
    return this.write((d) => {
      const x = d.decisions[id];
      if (!x) throw new NotFoundError(`No decision ${id}`);
      const v = x.version ?? 1;
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      d.decisions[id] = { ...x, ...patch, id, version: v + 1 };
      return d.decisions[id];
    });
  }

  async getLog(id: string) { return (await this.data()).d.log[id] ?? null; }

  setLog(id: string, doc: LogDoc, ifVersion?: number) {
    return this.write((d) => {
      const v = d.log[id]?.version ?? (d.log[id] ? 1 : 0);
      if (ifVersion !== undefined && ifVersion !== v) throw new ConflictError(v);
      d.log[id] = { entries: doc.entries, version: v + 1 };
      return d.log[id];
    });
  }

  putRun(run: Run) {
    return this.write((d) => { d.runs[run.id] = { ...run, version: 1 }; return d.runs[run.id]; });
  }

  async getTicket(id: string) { return (await this.data()).d.tickets[id] ?? null; }
  async waitingTickets(runner: string) {
    return Object.values((await this.data()).d.tickets).filter((t) => t.waiting && (t.runner ?? 'claude') === runner);
  }
  async mergeTickets() {
    return Object.values((await this.data()).d.tickets).filter((t) => t.status === 'done' && t.mergeRequested);
  }
  async boardSig() {
    const { d, b } = await this.data();
    const sum = (o: Record<string, { version?: number }>) => Object.values(o).reduce((a, x) => a + (x.version ?? 1), 0) + '.' + Object.keys(o).length;
    return `${sum(d.tickets)}-${sum(d.decisions)}-${b.projects[this.projectId]?.version ?? 0}`;
  }

  async runStats(since: number): Promise<RunStat[]> {
    return Object.values((await this.data()).d.runs || {})
      .filter((r) => (r.startedAt || 0) > since)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .map(({ id, ticketId, runner, role, status, startedAt, endedAt, model, usage }) => ({ id, ticketId, runner, role, status, startedAt, endedAt, model, usage }));
  }

  async logsBetween(from: number, to: number) {
    const out: Record<string, LogEntry[]> = {};
    for (const [id, doc] of Object.entries((await this.data()).d.log)) {
      const hit = (doc.entries || []).filter((e) => e.at >= from && e.at < to);
      if (hit.length) out[id] = hit;
    }
    return out;
  }

  createTicket(input: NewTicket) {
    return this.write((d) => {
      const all = Object.values(d.tickets);
      const id = nextId(input.kind, Object.keys(d.tickets));
      const waveName = input.waveName || (input.wave ? all.find((x) => x.wave === input.wave && x.waveName)?.waveName : undefined);
      const t = buildTicket(id, { ...input, waveName }, Math.max(0, ...all.map((x) => x.seq || 0)) + 1, Math.max(0, ...all.map((x) => x.order || 0)) + 1);
      d.tickets[id] = { ...t, version: 1 };
      return d.tickets[id];
    });
  }
}
