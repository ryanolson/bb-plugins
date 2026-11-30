import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  blockedReason, hostContract, needsUpdate, runRecord, sha, STATUS_TIMEOUT_MS,
  type Checkout, type HostStatus, type RunRecord, type TargetCheck, type UpdateReply,
} from "./contract.ts";
import { updateState } from "./update-state.ts";

const COMMAND_TIMEOUT_MS = 15_000;
const APPLY_TIMEOUT_MS = 15 * 60_000;
const START_TIMEOUT_MS = 8_000;
const MAX_PATH_BYTES = 96 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;

type Runner = ReturnType<typeof createRunner>;

class CommandError extends Error {
  readonly exitCode: number;

  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

function createRunner(env: NodeJS.ProcessEnv) {
  return function run(label: string, command: string, args: string[], options: {
    signal?: AbortSignal;
    timeout?: number;
    capture?: boolean;
    trackCommand?: (pid: number) => void;
  } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      // Keep a mutating command gated until its process group is in the run record.
      const gated = options.trackCommand !== undefined;
      const child = spawn(gated ? "/bin/sh" : command, gated
        ? ["-c", 'IFS= read -r ready || exit 125; exec "$@"', "dotfiles", command, ...args] : args, {
        cwd: env.HOME,
        env,
        detached: true,
        stdio: [gated ? "pipe" : "ignore", options.capture === false ? "ignore" : "pipe", "ignore"],
      });
      const output: Buffer[] = [];
      let size = 0;
      let failure: CommandError | undefined;
      function stop(error: CommandError) {
        if (failure) return;
        failure = error;
        if (child.pid !== undefined) {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch { child.kill("SIGKILL"); }
        }
      }
      const abort = () => stop(new CommandError(1, `${label} was cancelled.`));
      const timer = setTimeout(() => stop(new CommandError(124, `${label} timed out.`)), options.timeout ?? COMMAND_TIMEOUT_MS);
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) stop(new CommandError(1, `${label} produced too much output.`));
        if (!failure) output.push(chunk);
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        failure ??= new CommandError(1, error.code === "ENOENT" ? `${command} is unavailable.` : `${label} could not run.`);
      });
      child.stdin?.on("error", () => {});
      if (options.trackCommand && child.pid !== undefined && !failure) {
        try {
          options.trackCommand(child.pid);
          child.stdin?.end("ready\n");
        } catch {
          stop(new CommandError(1, `${label} could not record its process group.`));
        }
      }
      child.once("close", (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        if (failure) reject(failure);
        else if (code === 0) resolve(Buffer.concat(output).toString("utf8"));
        else reject(new CommandError(code ?? 1, `${label} exited with code ${code ?? 1}.`));
      });
    });
  };
}

function safeFailure(error: unknown): CommandError {
  return error instanceof CommandError ? error : new CommandError(1, "The dotfiles operation failed.");
}

async function sourcePath(run: Runner, signal?: AbortSignal): Promise<string> {
  const source = (await run("chezmoi source-path", "chezmoi", ["source-path"], { signal })).replace(/\r?\n$/, "");
  if (!isAbsolute(source) || /[\r\n\0]/.test(source)) throw new CommandError(1, "Could not locate the chezmoi source.");
  return source;
}

async function inspectTargets(run: Runner, signal?: AbortSignal): Promise<TargetCheck> {
  const status = await run("chezmoi status", "chezmoi", ["status", "--no-tty", "--path-style", "absolute"], { signal });
  const editedPaths: string[] = [];
  let editedTargets = 0;
  let pendingTargets = 0;
  let pathBytes = 0;
  for (const line of status.split("\n")) {
    if (line === "" || line[1] === "R") continue;
    if (!/^[ ADM?]{2} /.test(line)) throw new CommandError(1, "Could not read chezmoi status columns.");
    if (line[0] !== " ") {
      editedTargets++;
      const path = line.slice(3);
      if (!isAbsolute(path) || path.includes("\0")) throw new CommandError(1, "Could not read an edited target path from chezmoi status.");
      const size = Buffer.byteLength(JSON.stringify(path)) + 1;
      if (pathBytes + size <= MAX_PATH_BYTES) {
        editedPaths.push(path);
        pathBytes += size;
      }
    }
    if (line[1] !== " ") pendingTargets++;
  }
  return { checkedAt: Date.now(), editedTargets, pendingTargets, editedPaths };
}

function parseSha(output: string): string {
  const parsed = sha.safeParse(output.trim());
  if (!parsed.success) throw new CommandError(1, "Git did not report a commit SHA.");
  return parsed.data;
}

async function inspect(run: Runner, source: string, signal?: AbortSignal): Promise<Checkout> {
  const git = (label: string, ...args: string[]) => run(label, "git", ["-C", source, ...args], { signal });
  const [head, upstream, changes, branchRef] = await Promise.all([
    git("git rev-parse", "rev-parse", "HEAD"),
    git("git ls-remote origin/main", "ls-remote", "--exit-code", "origin", "refs/heads/main"),
    git("git status", "status", "--porcelain", "-z", "--untracked-files=normal"),
    git("git rev-parse branch", "rev-parse", "--symbolic-full-name", "HEAD"),
  ]);
  const current = parseSha(head);
  const latest = parseSha(upstream.split("\t", 1)[0]);
  let ahead = 0;
  let behind = 0;
  if (current !== latest) {
    try {
      await git("git cat-file", "cat-file", "-e", `${latest}^{commit}`);
    } catch {
      // Download missing objects without moving refs or touching the checkout.
      await git("git fetch origin/main", "fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--refmap=", "origin", "refs/heads/main");
    }
    const counts = (await git("git rev-list", "rev-list", "--left-right", "--count", `${current}...${latest}`)).trim();
    if (!/^\d+\s+\d+$/.test(counts)) throw new CommandError(1, "Could not count commits against origin/main.");
    [ahead, behind] = counts.split(/\s+/).map(Number);
  }
  return {
    current, latest, ahead, behind, diverged: ahead > 0 && behind > 0,
    dirty: changes.length > 0,
    onMain: branchRef.trim() === "refs/heads/main",
  };
}

function updateEnvironment(base: NodeJS.ProcessEnv) {
  return { ...base, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

type State = ReturnType<typeof updateState>;

// The detached process imports this bundle before any script can reload the plugin.
export async function runDetachedUpdate(input: unknown) {
  const record = runRecord.parse(input);
  if (Date.now() - record.startedAt > START_TIMEOUT_MS) return;
  const run = createRunner(updateEnvironment(process.env));
  const state = updateState(process.env);
  if (!state.start(record)) return;
  const target = record.target;
  const previous = state.observe().lastUpdate;
  const tail: string[] = [];
  let exitCode = 0;
  let canRetry = previous?.target === target && previous.outcome === "failed" && previous.canRetry !== false;
  let targets: TargetCheck | undefined;
  const trackCommand = (pid: number) => state.trackCommand(record.id, pid);

  try {
    const source = await sourcePath(run);
    const checkout = await inspect(run, source);
    const gitRefusal = blockedReason(checkout, null);
    if (gitRefusal) throw new CommandError(1, gitRefusal);
    if (checkout.latest !== target) throw new CommandError(1, "origin/main changed. Refresh status before updating.");
    targets = await inspectTargets(run);
    const targetRefusal = blockedReason(checkout, targets);
    if (targetRefusal) throw new CommandError(1, targetRefusal);
    if (!needsUpdate(checkout, targets, previous)) {
      state.finish({
        ...record, outcome: "noop", exitCode: 0, finishedAt: Date.now(),
        tail: ["The dotfiles are already current."], canRetry: false, targets,
      });
      return;
    }

    const readHead = async () => parseSha(await run("git rev-parse", "git", ["-C", source, "rev-parse", "HEAD"]));
    canRetry = true;
    await run("git pull", "git", ["-C", source, "pull", "--ff-only", "--no-rebase", "origin", target], { capture: false, trackCommand });
    tail.push("Fast-forward pull completed.");
    if (await readHead() !== target) throw new CommandError(1, "HEAD did not match the approved SHA after pull.");
    targets = await inspectTargets(run);
    if (targets.editedTargets > 0) throw new CommandError(1, `Found ${targets.editedTargets} locally edited target(s) after pull.`);
    await run("chezmoi apply", "chezmoi", ["apply", "--no-tty"], { timeout: APPLY_TIMEOUT_MS, capture: false, trackCommand });
    tail.push("chezmoi apply completed.");
    targets = await inspectTargets(run);
    if (await readHead() !== target) throw new CommandError(1, "HEAD did not match the approved SHA after apply.");
    if (targets.editedTargets > 0 || targets.pendingTargets > 0) {
      throw new CommandError(1, `Verification found ${targets.pendingTargets} target(s) still pending and ${targets.editedTargets} with local edits.`);
    }
    tail.push("Verified HEAD and managed targets.");
  } catch (error) {
    const failure = safeFailure(error);
    exitCode = failure.exitCode;
    tail.push(failure.message);
  }
  state.finish({
    ...record, outcome: exitCode === 0 ? "passed" : "failed", exitCode, finishedAt: Date.now(), tail, canRetry, targets,
  });
}

async function launch(
  executable: string, args: string[], env: NodeJS.ProcessEnv, state: State, record: RunRecord, signal: AbortSignal,
): Promise<"accepted" | "busy" | "exited"> {
  signal.throwIfAborted();
  const child = spawn(executable, args, { cwd: env.HOME || homedir(), env, detached: true, stdio: "ignore" });
  let exited = false;
  child.once("error", () => { exited = true; });
  child.once("exit", () => { exited = true; });
  child.unref();
  while (!signal.aborted) {
    const { active, lastUpdate } = state.observe();
    if (active?.id === record.id || lastUpdate?.id === record.id) return "accepted";
    if (exited) return active ? "busy" : "exited";
    await sleep(25, undefined, { signal });
  }
  signal.throwIfAborted();
  return "exited";
}

export function createHostEntry({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const state = updateState(env);
  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      async status({ targets: includeTargets }, { signal }): Promise<HostStatus> {
        const empty = { running: null, lastUpdate: null, checkout: null, targets: null, targetError: null };
        let recorded;
        try {
          recorded = state.read();
        } catch {
          return { ...empty, ok: false, reason: "Could not read the dotfiles update state." };
        }
        if (recorded.running || recorded.reason) return { ...empty, ...recorded, ok: recorded.reason === null };

        const bounded = AbortSignal.any([signal, AbortSignal.timeout(STATUS_TIMEOUT_MS - 5_000)]);
        const run = createRunner(updateEnvironment(env));
        let checkout;
        try {
          checkout = await inspect(run, await sourcePath(run, bounded), bounded);
        } catch (error) {
          return { ...empty, ...recorded, ok: false, reason: safeFailure(error).message };
        }

        const status = { ...empty, ...recorded, ok: true, checkout };
        if (!includeTargets) return status;
        try {
          return { ...status, targets: await inspectTargets(run, bounded) };
        } catch (error) {
          return { ...status, targetError: safeFailure(error).message };
        }
      },

      async update({ target, hold }, { signal }): Promise<UpdateReply> {
        if (hold !== null) return { ok: false, reason: `Machine is held (${hold}).` };
        if (signal.aborted) return { ok: false, reason: "Update request was cancelled." };
        try {
          const current = state.read();
          if (current.reason) return { ok: false, reason: current.reason };
          if (current.running) return { ok: false, reason: "A dotfiles update is already running." };
        } catch {
          return { ok: false, reason: "Could not read the dotfiles update state." };
        }
        const record = { id: randomUUID(), target, startedAt: Date.now() };
        const args = [
          "--input-type=module", "-e",
          "const host = await import(process.argv[1]); await host.runDetachedUpdate(JSON.parse(process.argv[2]));",
          import.meta.url, JSON.stringify(record),
        ];
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]);
        try {
          // A new scope leaves the BB daemon's cgroup and inherits its environment.
          let launched = process.platform === "linux"
            ? await launch("systemd-run", ["--user", "--scope", "--collect", "--quiet", `--unit=bb-dotfiles-${record.id}`, "--", process.execPath, ...args], env, state, record, bounded)
            : "exited";
          if (launched === "exited") launched = await launch(process.execPath, args, env, state, record, bounded);
          if (launched === "accepted") return { ok: true, id: record.id, target };
          if (launched === "busy") return { ok: false, reason: "A dotfiles update is already running." };
          return { ok: false, reason: "The updater exited before recording its start." };
        } catch {
          return { ok: false, reason: "The updater did not acknowledge its start. Check status to see whether it started." };
        }
      },
    },
  });
}

export default createHostEntry();
