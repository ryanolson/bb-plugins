import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  blockedReason, canRetry, hostContract, runRecord, sha, updateReply, updateResult,
  type Checkout, type HostStatus, type RunRecord, type UpdateReply, type UpdateResult,
} from "./contract.ts";

const COMMAND_TIMEOUT_MS = 15_000;
const APPLY_TIMEOUT_MS = 15 * 60_000;
const ACTIVE_DEADLINE_MS = 20 * 60_000;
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
  } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: env.HOME,
        env,
        detached: true,
        stdio: ["ignore", options.capture === false ? "ignore" : "pipe", "ignore"],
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

async function targetCounts(run: Runner, signal?: AbortSignal) {
  const status = await run("chezmoi status", "chezmoi", ["status", "--no-tty"], { signal });
  let editedTargets = 0;
  let pendingTargets = 0;
  for (const line of status.split("\n")) {
    if (line === "" || line[1] === "R") continue;
    if (!/^[ ADM?]{2} /.test(line)) throw new CommandError(1, "Could not read chezmoi status columns.");
    if (line[0] !== " ") editedTargets++;
    if (line[1] !== " ") pendingTargets++;
  }
  return { editedTargets, pendingTargets };
}

function parseSha(output: string): string {
  const parsed = sha.safeParse(output.trim());
  if (!parsed.success) throw new CommandError(1, "Git did not report a commit SHA.");
  return parsed.data;
}

async function inspect(run: Runner, source: string, signal?: AbortSignal): Promise<Checkout> {
  const git = (label: string, ...args: string[]) => run(label, "git", ["-C", source, ...args], { signal });
  const [head, upstream, changes, branchRef, targets] = await Promise.all([
    git("git rev-parse", "rev-parse", "HEAD"),
    git("git ls-remote origin/main", "ls-remote", "--exit-code", "origin", "refs/heads/main"),
    git("git status", "status", "--porcelain", "-z", "--untracked-files=normal"),
    git("git rev-parse branch", "rev-parse", "--symbolic-full-name", "HEAD"),
    targetCounts(run, signal),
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
    ...targets,
  };
}

function statePaths(env: NodeJS.ProcessEnv) {
  const dir = join(env.HOME || homedir(), ".local", "state", "bb-dotfiles");
  return { dir, active: join(dir, "active.json"), result: join(dir, "result.json") };
}

function readRecord<T>(path: string, schema: { parse(input: unknown): T }): T | null {
  try {
    return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CommandError(1, "Could not read the dotfiles update state.");
  }
}

function updateEnvironment(base: NodeJS.ProcessEnv) {
  return { ...base, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

function lock(paths: ReturnType<typeof statePaths>, record: RunRecord) {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const temporary = join(paths.dir, `${record.id}.active`);
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, paths.active);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CommandError(1, "A dotfiles update is already running.");
    throw error;
  } finally {
    unlinkSync(temporary);
  }
}

// The detached process imports this bundle before any script can reload the plugin.
export async function runDetachedUpdate(target: string) {
  const run = createRunner(updateEnvironment(process.env));
  const paths = statePaths(process.env);
  const record = { id: randomUUID(), target: sha.parse(target), startedAt: Date.now() };
  const tail: string[] = [];
  let locked = false;
  let accepted = false;
  let exitCode = 0;
  function acknowledge(reply: UpdateReply) {
    if (process.connected) process.send?.(reply, () => { if (process.connected) process.disconnect?.(); });
  }
  try {
    lock(paths, record);
    locked = true;
    const source = await sourcePath(run);
    const checkout = await inspect(run, source);
    const refusal = blockedReason(checkout);
    if (refusal) throw new CommandError(1, refusal);
    if (checkout.latest !== target) throw new CommandError(1, "origin/main changed. Refresh status before updating.");
    if (checkout.behind === 0 && !canRetry(checkout, readRecord(paths.result, updateResult))) {
      throw new CommandError(1, "The dotfiles are already current.");
    }
    // Send acceptance before the apply can reload the plugin.
    if (!process.connected) return;
    await new Promise<void>((resolve, reject) => {
      process.send?.({ ok: true, id: record.id, target }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    accepted = true;
    if (process.connected) process.disconnect?.();

    const git = (label: string, args: string[], capture: boolean) => run(label, "git", ["-C", source, ...args], { capture });
    const readHead = async () => parseSha(await git("git rev-parse", ["rev-parse", "HEAD"], true));
    await git("git pull", ["pull", "--ff-only", "--no-rebase", "origin", target], false);
    tail.push("Fast-forward pull completed.");
    if (await readHead() !== target) throw new CommandError(1, "HEAD did not match the approved SHA after pull.");
    const { editedTargets } = await targetCounts(run);
    if (editedTargets > 0) throw new CommandError(1, `Found ${editedTargets} locally edited target(s) after pull.`);
    await run("chezmoi apply", "chezmoi", ["apply", "--no-tty"], { timeout: APPLY_TIMEOUT_MS, capture: false });
    tail.push("chezmoi apply completed.");
    const [head, counts] = await Promise.all([readHead(), targetCounts(run)]);
    if (head !== target) throw new CommandError(1, "HEAD did not match the approved SHA after apply.");
    if (counts.editedTargets > 0 || counts.pendingTargets > 0) {
      throw new CommandError(1, `Verification found ${counts.pendingTargets} target(s) still pending and ${counts.editedTargets} with local edits.`);
    }
    tail.push("Verified HEAD and managed targets.");
  } catch (error) {
    const failure = safeFailure(error);
    exitCode = failure.exitCode;
    if (!accepted) acknowledge({ ok: false, reason: failure.message });
    else tail.push(failure.message);
  } finally {
    if (accepted) {
      const result: UpdateResult = {
        ...record, outcome: exitCode === 0 ? "passed" : "failed", exitCode, finishedAt: Date.now(), tail,
      };
      const temporary = join(paths.dir, `${record.id}.result`);
      writeFileSync(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, paths.result);
    }
    if (locked) unlinkSync(paths.active);
  }
}

export function createHostEntry({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const paths = statePaths(env);
  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      async status(_input, { signal }): Promise<HostStatus> {
        let lastUpdate = null;
        try {
          const running = readRecord(paths.active, runRecord);
          lastUpdate = readRecord(paths.result, updateResult);
          if (running && Date.now() - running.startedAt > ACTIVE_DEADLINE_MS) {
            throw new CommandError(1, "The previous update did not finish. Ryan must check the host before clearing the update lock.");
          }
          if (running) return { ok: true, checkout: null, reason: null, running, lastUpdate };
          const run = createRunner(updateEnvironment(env));
          const checkout = await inspect(run, await sourcePath(run, signal), signal);
          return { ok: true, checkout, reason: null, running: null, lastUpdate };
        } catch (error) {
          return { ok: false, checkout: null, reason: safeFailure(error).message, running: null, lastUpdate };
        }
      },
      async update({ target, hold }, { signal }): Promise<UpdateReply> {
        if (hold !== null) return { ok: false, reason: `Machine is held: ${hold}` };
        if (signal.aborted) return { ok: false, reason: "Update request was cancelled." };
        const child = spawn(process.execPath, [
          "--input-type=module", "-e",
          "const host = await import(process.argv[1]); await host.runDetachedUpdate(process.argv[2]);",
          import.meta.url, target,
        ], { cwd: env.HOME || homedir(), env, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        return new Promise((resolve) => {
          let finished = false;
          function finish(reply: UpdateReply) {
            if (finished) return;
            finished = true;
            signal.removeEventListener("abort", cancel);
            if (child.connected) child.disconnect();
            child.unref();
            resolve(reply);
          }
          function cancel() { finish({ ok: false, reason: "Update request was cancelled. Refresh to check whether it started." }); }
          signal.addEventListener("abort", cancel, { once: true });
          child.once("message", (message) => {
            const reply = updateReply.safeParse(message);
            finish(reply.success ? reply.data : { ok: false, reason: "The detached updater returned an invalid reply." });
          });
          child.once("exit", () => finish({ ok: false, reason: "The detached updater exited before accepting the update." }));
          child.once("error", () => finish({ ok: false, reason: "Could not start the detached updater." }));
        });
      },
    },
  });
}

export default createHostEntry();
