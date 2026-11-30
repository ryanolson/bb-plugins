import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { needsUpdate } from "./contract.ts";

const hostEntry = new URL(process.env.DOTFILES_TEST_HOST_ENTRY ?? "./host.ts", import.meta.url).href;
const runId = "b05515b2-7324-4e90-8af0-1a1ec78fcd29";
const baseline = " R run_after_agent-plugins.sh\n";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "bb-dotfiles-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const writer = join(root, "writer");
  const source = join(root, "source");
  const env = {
    HOME: root,
    PATH: `${root}:${process.env.PATH}`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const commit = (cwd: string, name: string) => {
    writeFileSync(join(cwd, name), name);
    git(cwd, "add", name);
    git(cwd, "commit", "-m", name);
    return git(cwd, "rev-parse", "HEAD");
  };
  git(root, "init", "--bare", "--initial-branch=main", origin);
  git(root, "clone", origin, writer);
  const initial = commit(writer, "initial");
  git(writer, "push", "origin", "main");
  git(root, "clone", origin, source);
  const advance = (name = "upstream") => {
    const sha = commit(writer, name);
    git(writer, "push", "origin", "main");
    return sha;
  };
  writeFileSync(join(root, "status"), baseline);
  writeFileSync(join(root, "chezmoi"), `#!/bin/sh
case "$*" in
  'source-path') printf '%s\\n' "$HOME/source" ;;
  'status --no-tty --path-style absolute')
    printf 'status\\n' >> "$HOME/status-calls"
    while test -e "$HOME/wait-to-check"; do sleep 0.05; done
    cat "$HOME/status" ;;
  'status --no-tty') cat "$HOME/status" ;;
  'apply --no-tty')
    printf '%s\\n' "$*" >> "$HOME/apply-argv"
    printf 'opaque-secret-fixture\\n' >&2
    while test -e "$HOME/wait-to-apply"; do sleep 0.05; done
    if test -e "$HOME/fail-apply"; then exit 41; fi
    if test -e "$HOME/status-after"; then cp "$HOME/status-after" "$HOME/status"; fi ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(root, "systemd-run"), `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/scope-argv"
if test -e "$HOME/use-real-scope"; then exec /usr/bin/systemd-run "$@"; fi
if ! test -e "$HOME/use-scope"; then exit 1; fi
while test "$1" != --; do shift; done
shift
exec "$@"
`, { mode: 0o700 });
  const state = join(root, ".local/state/bb-dotfiles");
  const activePath = join(state, "active.json");
  const resultPath = join(state, "result.json");
  const mark = (name: string, contents = "") => writeFileSync(join(root, name), contents);
  const unmark = (name: string) => rmSync(join(root, name));
  return { env, root, source, git, commit, initial, advance, mark, unmark, resultPath, activePath };
}

type Fixture = ReturnType<typeof fixture>;

async function host(f: Fixture, env: NodeJS.ProcessEnv = f.env) {
  const { createHostEntry } = await import(hostEntry) as typeof import("./host.ts");
  const entry = createHostEntry({ env });
  const context = { signal: new AbortController().signal } as Parameters<typeof entry.handlers.status>[1];
  return {
    status: (targets = true) => entry.handlers.status({ targets }, context),
    update: (target: string, hold: string | null = null) => entry.handlers.update({ target, hold }, context),
  };
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(25);
  }
  assert.fail("Timed out waiting for the detached worker");
}

function maybeRead(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

for (const [label, local, remote, dirty] of [
  ["current", 0, 0, false],
  ["behind", 0, 2, false],
  ["ahead", 1, 0, false],
  ["diverged", 1, 1, false],
  ["dirty", 0, 1, true],
] as const) {
  test(`status reports ${label}`, async (t) => {
    const f = fixture(t);
    const current = local ? f.commit(f.source, "local") : f.initial;
    let latest = f.initial;
    for (let i = 0; i < remote; i++) latest = f.advance(`upstream-${i}`);
    if (dirty) writeFileSync(join(f.source, "untracked"), "local");
    const status = await (await host(f)).status();
    assert.equal(status.ok, true);
    assert.deepEqual(status.checkout, {
      current, latest, ahead: local, behind: remote, diverged: local > 0 && remote > 0,
      dirty, onMain: true,
    });
    assert.equal(f.git(f.source, "rev-parse", "origin/main"), f.initial);
  });
}

test("status returns edited paths only and leaves out script and pending paths", async (t) => {
  const f = fixture(t);
  const edited = [join(f.root, ".gitconfig"), join(f.root, "file with spaces")];
  f.mark("status", baseline + `MM ${edited[0]}\nD  ${edited[1]}\n M pending\nMR another-script\n`);
  const status = await (await host(f)).status();
  const targets = status.targets;
  assert.equal(targets?.editedTargets, 2);
  assert.equal(targets?.pendingTargets, 2);
  assert.deepEqual(targets?.editedPaths, edited);
  assert.ok(targets && targets.checkedAt > 0);
  assert.doesNotMatch(JSON.stringify(status), /agent-plugins|another-script|"pending"/);
});

test("a git-only check never renders chezmoi targets", async (t) => {
  const f = fixture(t);
  f.mark("status", "invalid template output\n");
  const latest = f.advance();
  const status = await (await host(f)).status(false);
  assert.equal(status.ok, true);
  assert.equal(status.checkout?.latest, latest);
  assert.equal(status.checkout?.behind, 1);
  assert.equal(status.targets, null);
  assert.equal(maybeRead(join(f.root, "status-calls")), undefined);
});

for (const [reason, pattern] of [
  ["held", /held.*owner hold/i],
  ["dirty", /dirty/i],
  ["ahead", /ahead/i],
  ["diverged", /diverged/i],
  ["edited", /edited target/i],
  ["branch", /branch main/i],
  ["stale", /changed.*refresh/i],
] as const) {
  test(`update refuses a ${reason} machine before pull or apply`, async (t) => {
    const f = fixture(t);
    const target = reason === "ahead" ? f.initial : f.advance();
    if (reason === "dirty") writeFileSync(join(f.source, "untracked"), "local");
    if (reason === "ahead" || reason === "diverged") f.commit(f.source, "local");
    if (reason === "edited") f.mark("status", baseline + `MM ${join(f.root, ".config/private")}\n`);
    if (reason === "branch") f.git(f.source, "switch", "-c", "topic");
    if (reason === "stale") f.advance("newer");
    const before = f.git(f.source, "rev-parse", "HEAD");
    const reply = await (await host(f)).update(target, reason === "held" ? "owner hold" : null);
    if (reason === "held") {
      assert.equal(reply.ok, false);
      assert.match(reply.reason, pattern);
    } else {
      assert.equal(reply.ok, true);
      const result = JSON.parse(await until(() => maybeRead(f.resultPath)));
      assert.equal(result.id, reply.id);
      assert.equal(result.outcome, "failed");
      assert.match(result.tail.at(-1), pattern);
    }
    assert.equal(f.git(f.source, "rev-parse", "HEAD"), before);
    assert.equal(maybeRead(join(f.root, "apply-argv")), undefined);
  });
}

test("update pulls the approved SHA ff-only and applies without force", async (t) => {
  const f = fixture(t);
  const target = f.advance();
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(f.root, "git"), `#!/bin/sh
if test "$3" = pull; then printf '%s\\n' "$*" > "$HOME/pull-argv"; fi
exec "${realGit}" "$@"
`, { mode: 0o700 });
  const client = await host(f);
  const started = await client.update(target);
  assert.equal(started.ok, true);
  const result = JSON.parse(await until(() => maybeRead(f.resultPath)));
  assert.equal(result.outcome, "passed");
  assert.equal(result.exitCode, 0);
  assert.equal(result.target, target);
  assert.equal(f.git(f.source, "rev-parse", "HEAD"), target);
  assert.match(readFileSync(join(f.root, "pull-argv"), "utf8"), /pull --ff-only --no-rebase origin [0-9a-f]+\n$/);
  assert.equal(readFileSync(join(f.root, "apply-argv"), "utf8"), "apply --no-tty\n");
  assert.doesNotMatch(JSON.stringify(result), /opaque-secret-fixture/);
});

test("apply failure records the exit code and permits an explicit retry", async (t) => {
  const f = fixture(t);
  const target = f.advance();
  f.mark("fail-apply");
  const client = await host(f);
  assert.equal((await client.update(target)).ok, true);
  const failed = JSON.parse(await until(() => maybeRead(f.resultPath)));
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.exitCode, 41);
  assert.match(failed.tail.join("\n"), /chezmoi apply.*41/);
  assert.doesNotMatch(JSON.stringify(failed), /opaque-secret-fixture/);
  await until(asyncStatusIdle(client));
  f.unmark("fail-apply");
  assert.equal((await client.update(target)).ok, true);
  const passed = JSON.parse(await until(() => {
    const value = maybeRead(f.resultPath);
    return value !== undefined && JSON.parse(value).outcome === "passed" ? value : undefined;
  }));
  assert.equal(passed.target, target);
});

function asyncStatusIdle(client: Awaited<ReturnType<typeof host>>) {
  return async () => ((await client.status()).running === null ? true : undefined);
}

test("post-apply verification fails when a target still differs", async (t) => {
  const f = fixture(t);
  f.mark("status-after", baseline + " M outstanding\n");
  const client = await host(f);
  assert.equal((await client.update(f.advance())).ok, true);
  const result = JSON.parse(await until(() => maybeRead(f.resultPath)));
  assert.equal(result.outcome, "failed");
  assert.match(result.tail.join("\n"), /1 target/);
  assert.doesNotMatch(JSON.stringify(result), /outstanding/);
});

test("detached fallback survives a killed host process and a replacement reads its result", async (t) => {
  const f = fixture(t);
  const target = f.advance();
  f.mark("wait-to-apply");
  t.after(() => rmSync(join(f.root, "wait-to-apply"), { force: true }));
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { createHostEntry } = await import(process.argv[1]);
    const host = createHostEntry();
    const result = await host.handlers.update({ target: process.argv[2], hold: null }, { signal: new AbortController().signal });
    process.send(result);
    setInterval(() => {}, 1000);
  `, hostEntry, target], { env: f.env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  const [accepted] = await Promise.race([
    once(child, "message"),
    once(child, "exit").then(([code]) => assert.fail(`Host exited before acknowledgement (${code})`)),
  ]);
  assert.equal(accepted.ok, true);
  if (process.platform === "linux") assert.match(readFileSync(join(f.root, "scope-argv"), "utf8"), /--user\n--scope\n/);
  await until(() => maybeRead(join(f.root, "apply-argv")));
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  const replacement = await host(f);
  assert.equal((await replacement.status()).running?.id, accepted.id);
  const duplicate = await replacement.update(target);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.reason, /already running/i);
  f.unmark("wait-to-apply");
  await until(() => maybeRead(f.resultPath));
  assert.equal((await replacement.status()).lastUpdate?.id, accepted.id);
  assert.equal((await replacement.status()).lastUpdate?.outcome, "passed");
  assert.equal(readFileSync(join(f.root, "apply-argv"), "utf8"), "apply --no-tty\n");
});


test("a dead updater on another boot becomes a failed result and can be retried", async (t) => {
  const f = fixture(t);
  mkdirSync(dirname(f.activePath), { recursive: true });
  writeFileSync(f.activePath, JSON.stringify({
    id: runId, target: f.initial, startedAt: Date.now(), pid: process.pid,
    bootId: "a-different-boot", birth: null, commandPid: null,
  }));
  const client = await host(f);
  const status = await client.status(false);
  assert.equal(status.ok, true);
  assert.equal(status.running, null);
  assert.equal(status.lastUpdate?.id, runId);
  assert.equal(status.lastUpdate?.outcome, "failed");
  assert.match(status.lastUpdate?.tail.at(-1) ?? "", /interrupted/i);
  assert.equal(maybeRead(f.activePath), undefined);
  const retry = await client.update(f.initial);
  assert.equal(retry.ok, true);
  await until(() => {
    const result = JSON.parse(readFileSync(f.resultPath, "utf8"));
    return result.id === retry.id && result.outcome === "passed" ? true : undefined;
  });
});

test("already-pulled dotfiles with pending targets can be applied", async (t) => {
  const f = fixture(t);
  f.mark("status", " M pending\n");
  f.mark("status-after", baseline);
  const client = await host(f);
  const reply = await client.update(f.initial);
  assert.equal(reply.ok, true);
  const result = JSON.parse(await until(() => maybeRead(f.resultPath)));
  assert.equal(result.outcome, "passed");
  assert.equal(readFileSync(join(f.root, "apply-argv"), "utf8"), "apply --no-tty\n");
});

test("acceptance precedes template checks and records a refusal after a slow preflight", async (t) => {
  const f = fixture(t);
  const target = f.advance();
  f.mark("wait-to-check");
  f.mark("status", `MM ${join(f.root, ".gitconfig")}\n`);
  const client = await host(f);
  const reply = await Promise.race([client.update(target), sleep(2000, null, { ref: false })]);
  assert.ok(reply?.ok);
  const active = JSON.parse(readFileSync(f.activePath, "utf8"));
  assert.equal(active.id, reply.id);
  assert.ok(active.pid > 0);
  if (process.platform === "linux" || process.platform === "darwin") assert.equal(typeof active.bootId, "string");
  assert.equal(f.git(f.source, "rev-parse", "HEAD"), f.initial);
  assert.equal(maybeRead(f.resultPath), undefined);
  f.unmark("wait-to-check");
  const result = JSON.parse(await until(() => maybeRead(f.resultPath)));
  assert.equal(result.outcome, "failed");
  assert.match(result.tail.at(-1), /locally edited/);
  assert.equal(maybeRead(join(f.root, "apply-argv")), undefined);
});

test("Linux launches the updater through a transient user scope when available", { skip: process.platform !== "linux" }, async (t) => {
  const f = fixture(t);
  const real = process.env.DOTFILES_TEST_REAL_SCOPE === "1";
  f.mark(real ? "use-real-scope" : "use-scope");
  f.mark("wait-to-apply");
  const client = await host(f, {
    ...f.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  });
  const reply = await client.update(f.advance());
  assert.equal(reply.ok, true);
  await until(() => maybeRead(join(f.root, "apply-argv")));
  if (real) {
    const active = JSON.parse(readFileSync(f.activePath, "utf8"));
    assert.ok(readFileSync(`/proc/${active.pid}/cgroup`, "utf8").includes(`bb-dotfiles-${reply.id}.scope`));
  }
  f.unmark("wait-to-apply");
  const args = readFileSync(join(f.root, "scope-argv"), "utf8");
  assert.match(args, /--user\n--scope\n/);
  assert.match(args, /--unit=bb-dotfiles-/);
  const result = JSON.parse(await until(() => maybeRead(f.resultPath)));
  assert.equal(result.outcome, "passed");
});

test("a killed updater records failure and waits for its surviving apply before retry", async (t) => {
  const f = fixture(t);
  f.mark("wait-to-apply");
  t.after(() => rmSync(join(f.root, "wait-to-apply"), { force: true }));
  const client = await host(f);
  const reply = await client.update(f.advance());
  assert.equal(reply.ok, true);
  await until(() => maybeRead(join(f.root, "apply-argv")));
  const active = JSON.parse(readFileSync(f.activePath, "utf8"));
  assert.equal(typeof active.pid, "number");
  process.kill(active.pid, "SIGKILL");
  const interrupted = await until(async () => {
    const status = await client.status(false);
    return status.lastUpdate?.id === reply.id ? status : undefined;
  });
  assert.equal(interrupted.lastUpdate?.outcome, "failed");
  assert.match(interrupted.reason ?? "", /command.*previous.*running/i);
  assert.equal((await client.update(reply.target)).ok, false);
  f.unmark("wait-to-apply");
  await until(async () => (await client.status(false)).ok ? true : undefined);
  assert.equal(maybeRead(f.activePath), undefined);
  const retry = await client.update(reply.target);
  assert.equal(retry.ok, true);
  await until(() => {
    const result = JSON.parse(readFileSync(f.resultPath, "utf8"));
    return result.id === retry.id && result.outcome === "passed" ? true : undefined;
  });
});

test("edited target rows cannot expose non-path output", async (t) => {
  const f = fixture(t);
  f.mark("status", "MM opaque diagnostic from a template\n");
  const status = await (await host(f)).status();
  assert.equal(status.targets, null);
  assert.match(status.targetError ?? "", /could not read.*path/i);
  assert.doesNotMatch(JSON.stringify(status), /opaque diagnostic/);
});


test("a preflight refusal preserves an interrupted update for the same SHA", async (t) => {
  const f = fixture(t);
  mkdirSync(dirname(f.activePath), { recursive: true });
  writeFileSync(f.activePath, JSON.stringify({
    id: runId, target: f.initial, startedAt: Date.now(), pid: process.pid,
    bootId: "a-different-boot", birth: null, commandPid: null,
  }));
  const client = await host(f);
  assert.equal((await client.status(false)).lastUpdate?.canRetry, true);

  f.mark("source/untracked");
  const reply = await client.update(f.initial);
  assert.equal(reply.ok, true);
  await until(async () => (await client.status(false)).lastUpdate?.id === reply.id ? true : undefined);
  f.unmark("source/untracked");

  const clean = await client.status(false);
  assert.ok(clean.checkout);
  assert.equal(clean.targets, null);
  assert.equal(clean.lastUpdate?.outcome, "failed");
  assert.match(clean.lastUpdate?.tail.at(-1) ?? "", /dirty/i);
  assert.equal(clean.lastUpdate?.canRetry, true);
  assert.equal(needsUpdate(clean.checkout, clean.targets, clean.lastUpdate), true);
  assert.equal(maybeRead(join(f.root, "apply-argv")), undefined);
});

test("a clean, already-current checkout records a no-op with exit zero", async (t) => {
  const f = fixture(t);
  const client = await host(f);
  const reply = await client.update(f.initial);
  assert.equal(reply.ok, true);
  const result = await until(async () => {
    const status = await client.status(false);
    return status.lastUpdate?.id === reply.id ? status.lastUpdate : undefined;
  });
  assert.equal(result.outcome, "noop");
  assert.equal(result.exitCode, 0);
  assert.match(result.tail.at(-1) ?? "", /already current/i);
  assert.equal(maybeRead(join(f.root, "apply-argv")), undefined);
});
