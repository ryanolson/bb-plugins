import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { runRecord, updateResult, type RunRecord, type UpdateResult } from "./contract.ts";

const pid = z.number().int().positive();
const activeRecord = runRecord.extend({
  pid: pid.optional(),
  bootId: z.string().nullable().optional(),
  birth: z.string().nullable().optional(),
  commandPid: pid.nullable().optional(),
});
type ActiveRecord = z.infer<typeof activeRecord>;
const PREVIOUS_RUN_LIMIT = 20 * 60_000;

function bootId(): string | null {
  try {
    if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (process.platform === "darwin") {
      return execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    }
  } catch {
    // Process identity still detects a dead PID when the boot ID is unavailable.
  }
  return null;
}

const currentBoot = bootId();

function processBirth(pid: number): string | null | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" || fields[0] === "X" ? null : fields[19] ?? null;
    }
    const status = execFileSync("/bin/ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return status === "" || status.startsWith("Z") ? null : status.slice(status.indexOf(" ")).trim();
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function onThisBoot(active: ActiveRecord): boolean {
  return !currentBoot || !active.bootId || currentBoot === active.bootId;
}

function updaterAlive(active: ActiveRecord): boolean {
  if (!onThisBoot(active)) return false;
  if (!active.pid) return Date.now() - active.startedAt <= PREVIOUS_RUN_LIMIT;
  if (!isAlive(active.pid)) return false;
  const birth = active.birth ? processBirth(active.pid) : undefined;
  return birth === undefined || birth === active.birth;
}

function commandAlive(active: ActiveRecord): boolean {
  if (!active.commandPid || !onThisBoot(active) || !isAlive(-active.commandPid)) return false;
  // A process group can still exist when all its remaining members are zombies.
  try {
    const listing = execFileSync("/bin/ps", ["-ax", "-o", "pgid=", "-o", "stat="], {
      encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
    });
    return listing.split("\n").some((row) => {
      const [group, state] = row.trim().split(/\s+/);
      return Number(group) === active.commandPid && !state?.startsWith("Z");
    });
  } catch {
    return true;
  }
}

function read<T>(path: string, schema: { parse(input: unknown): T }): T | null {
  try { return schema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function write(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx", flush: true });
  renameSync(temporary, path);
}

export function updateState(env: NodeJS.ProcessEnv) {
  const dir = join(env.HOME || homedir(), ".local", "state", "bb-dotfiles");
  const activePath = join(dir, "active.json");
  const resultPath = join(dir, "result.json");

  // Serialize short JSON updates across processes. SQLite releases the lock if a process dies.
  function transaction<T>(work: () => T): T {
    const db = new DatabaseSync(join(dir, "state.db"));
    try {
      db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE");
      const result = work();
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  const active = () => read(activePath, activeRecord);
  const last = () => read(resultPath, updateResult);
  const observe = () => ({ active: active(), lastUpdate: last() });

  function reconcile() {
    const pending = active();
    let lastUpdate = last();
    if (!pending) return { running: null, lastUpdate, reason: null };
    const record = runRecord.parse(pending);
    if (updaterAlive(pending)) return { running: record, lastUpdate, reason: null };
    if (lastUpdate?.id !== record.id) {
      lastUpdate = {
        ...record, outcome: "failed", exitCode: 1, finishedAt: Date.now(), canRetry: true,
        tail: ["The dotfiles updater was interrupted before it could record a result."],
      };
      write(resultPath, lastUpdate);
    }
    if (commandAlive(pending)) {
      return { running: null, lastUpdate, reason: "A command from the previous update is still running." };
    }
    unlinkSync(activePath);
    return { running: null, lastUpdate, reason: null };
  }

  return {
    observe,
    read() {
      if (!existsSync(dir)) return { running: null, lastUpdate: null, reason: null };
      return transaction(reconcile);
    },
    start(record: RunRecord) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return transaction(() => {
        const state = reconcile();
        if (state.running || state.reason) return false;
        write(activePath, {
          ...record, pid: process.pid, bootId: currentBoot, birth: processBirth(process.pid) ?? null, commandPid: null,
        });
        return true;
      });
    },
    trackCommand(id: string, commandPid: number) {
      transaction(() => {
        const record = active();
        if (record?.id !== id) throw new Error("Update record no longer belongs to this process.");
        write(activePath, { ...record, commandPid });
      });
    },
    finish(result: UpdateResult) {
      transaction(() => {
        if (active()?.id !== result.id) return;
        write(resultPath, result);
        unlinkSync(activePath);
      });
    },
  };
}
