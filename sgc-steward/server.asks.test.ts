import { test } from "node:test";
import assert from "node:assert/strict";
import type { Panel } from "./lib/contract.ts";
import { PAUSE_OPTION, askDelivery, askRecord, blockDelivery, type Ask } from "./lib/asks.ts";
import { cardChoices } from "./lib/choices.ts";
import { LinearError } from "./lib/linear.ts";
import { questionAnswerInput } from "./lib/panel.ts";
import { answerCommentId } from "./lib/questions.ts";
import { KEY, QUESTIONS, rejection, revisionOf, setup } from "./test-support.ts";

type Harness = Awaited<ReturnType<typeof setup>>["harness"];

const list = async (harness: Harness) => (await harness.behavior.callRpc("questions.list", null)) as Panel;

/** `threadId` null runs the command outside any thread. */
function ask(harness: Harness, args: string[], threadId: string | null = "thr_asker") {
  const labelled = args.includes("--label") ? args : [...args, "--label", "Test project"];
  // A question offers 1 to 3 options; a test that names none gets one, unless
  // it is this helper's caller testing that refusal (see `runCli` there).
  const optioned = args.includes("--option") ? labelled : [...labelled, "--option", "Yes."];
  return harness.behavior.runCli(["ask", ...optioned], threadId === null ? { cwd: "/work" } : { threadId, cwd: "/work" });
}

async function askId(harness: Harness, args: string[], threadId = "thr_asker"): Promise<string> {
  const result = await ask(harness, [...args, "--json"], threadId);
  assert.equal(result.exitCode, 0, result.stderr);
  return (JSON.parse(result.stdout) as { id: string }).id;
}

function asAsk(view: Panel["asks"][number]): Ask {
  return { id: view.id, threadId: view.threadId, threadTitle: view.threadTitle, question: view.question, options: view.options, issue: view.issue, labels: view.labels, askedAt: view.askedAt };
}

test("an agent asks without waiting: the command stores the question and returns its id", async () => {
  const { harness, linear } = await setup();
  const result = await ask(harness, ["--question", "Ship the cache change today?", "--option", "Yes, today.", "--option", "No, wait.", "--issue", "TEAM-12", "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const { id, existing } = JSON.parse(result.stdout) as { id: string; existing: boolean };
  assert.match(id, /^bbq_[a-z0-9]{10}$/);
  assert.equal(existing, false);
  assert.deepEqual(linear.calls, [], "asking reads nothing from Linear");
  const panel = await list(harness);
  assert.deepEqual(
    panel.asks.map((open) => [open.id, open.threadId, open.threadTitle, open.question, open.issue]),
    [[id, "thr_asker", "Title of thr_asker", "Ship the cache change today?", "TEAM-12"]],
  );
  assert.deepEqual(panel.asks[0]!.options, [
    { letter: "A", text: "Yes, today.", recommended: true },
    { letter: "B", text: "No, wait.", recommended: false },
    { letter: "C", text: PAUSE_OPTION, recommended: false },
  ]);
  const signals = harness.inspection.realtimeSignals.filter((signal) => signal.channel === "questions");
  assert.deepEqual(signals.at(-1)?.payload, { newBlocks: 1 });

  const plain = await ask(harness, ["--question", "Which branch?", "--option", "main", "--option", "next", "--recommend", "B"]);
  assert.match(plain.stdout, /^Asked (bbq_[a-z0-9]{10})\. Keep working: the answer arrives in this thread as a message that starts with "\[sgc-steward\] Answer to \1"\.\nWarning: the label was not checked/);
  assert.deepEqual((await list(harness)).asks[1]!.options.map((option) => option.recommended), [false, true, false]);
  await askId(harness, ["--question", "Free form?", "--option", "x", "--recommend", "none"]);
  assert.deepEqual((await list(harness)).asks[2]!.options.map((option) => option.recommended), [false, false]);
});

test("ask warns about a table with no delimiter row, and stores the question as written", async () => {
  const { harness, linear, refresh } = await setup();
  linear.projects = ["Test project"];
  await refresh();
  const question = "Cost:\n| Load | Default |\n| Flood | 441k |";
  const plain = await ask(harness, ["--question", question, "--option", "Fine."]);
  assert.equal(plain.exitCode, 0, plain.stderr);
  const lines = plain.stdout.split("\n");
  assert.equal(lines.length, 2, plain.stdout);
  assert.match(lines[0]!, /^Asked bbq_/);
  assert.match(lines[1]!, /^Warning: .*the question \(line 2\).*\| --- \|/);
  assert.equal((await list(harness)).asks[0]!.question, question);

  const json = await ask(harness, ["--question", "Next?", "--option", "| a | b |\n| 1 | 2 |", "--json"]);
  const parsed = JSON.parse(json.stdout) as { id: string; existing: boolean; warnings?: string[] };
  assert.equal(parsed.existing, false);
  assert.equal(parsed.warnings?.length, 1);
  assert.match(parsed.warnings![0]!, /option A \(line 1\)/);

  // A clean question keeps the output it always had: no warning line, no warnings field.
  const clean = await ask(harness, ["--question", "Clean?\n\n| a | b |\n| --- | --- |\n| 1 | 2 |", "--json"]);
  assert.deepEqual(Object.keys(JSON.parse(clean.stdout) as object).sort(), ["existing", "id"]);
});

test("asking the same open question again returns its id, and a thread can have only so many open", async () => {
  const { harness } = await setup();
  const first = await askId(harness, ["--question", "Same?", "--option", "Yes."]);
  const again = await ask(harness, ["--question", "Same?", "--option", "Yes.", "--json"]);
  assert.deepEqual({ ...(JSON.parse(again.stdout) as object), warnings: undefined }, { id: first, existing: true, warnings: undefined });
  for (let n = 2; n <= 10; n += 1) await askId(harness, ["--question", `Question ${n}?`]);
  const eleventh = await ask(harness, ["--question", "Question 11?"]);
  assert.equal(eleventh.exitCode, 1);
  assert.match(eleventh.stderr, /thr_asker already has 10 open questions/);
  await askId(harness, ["--question", "Question 11?"], "thr_other");
});

test("an agent labels its question, and bb sgc questions shows the labels and filters by them", async () => {
  const { harness, linear, refresh } = await setup();
  linear.post(linear.addIssue("TEAM-1", ["checkin"]), "q1", QUESTIONS);
  await refresh();
  const both = await askId(harness, ["--question", "Ship it?", "--label", "Infra"]);
  const one = await askId(harness, ["--question", "Rename it?", "--label", "release"]);
  const none = await askId(harness, ["--question", "Lunch?", "--label", "Other"]);
  const listed = async (labels: string[], match?: "any" | "all") => {
    const result = await harness.behavior.runCli(["questions", "--cached", "--json", ...labels.flatMap((label) => ["--label", label]), ...(match === undefined ? [] : ["--match", match])]);
    const panel = JSON.parse(result.stdout) as Panel;
    return { asks: Object.fromEntries(panel.asks.map((row) => [row.id, row.labels])), issues: panel.issues.length };
  };
  assert.deepEqual(await listed([]), { asks: { [both]: ["Infra"], [one]: ["release"], [none]: ["Other"] }, issues: 1 }, "no filter lists everything, as before");
  assert.deepEqual(await listed(["release"]), { asks: { [one]: ["release"] }, issues: 0 });
  assert.deepEqual(await listed(["RELEASE", "infra"]), { asks: { [both]: ["Infra"], [one]: ["release"] }, issues: 0 }, "any label named, in any case");
  assert.deepEqual(await listed(["nope"]), { asks: {}, issues: 0 });

  const text = await harness.behavior.runCli(["questions", "--cached", "--label", "release"]);
  assert.match(text.stdout, new RegExp(`${one} {2}from .*, labels release\\n`));
  assert.doesNotMatch(text.stdout, /TEAM-1/, "TEAM-1 has no label release");
  assert.doesNotMatch(text.stdout, new RegExp(both));
  const empty = await harness.behavior.runCli(["questions", "--cached", "--label", "nope", "--label", "zzz"]);
  assert.match(empty.stdout, /No open bb questions with the label nope or zzz\./);
  assert.match(empty.stdout, /No open questions on TEAM issues with the label nope or zzz\./);
});

test("a Linear question takes its issue's labels, a grouped one as group/label, so one filter covers both kinds", async () => {
  const { harness, linear, refresh } = await setup();
  linear.post(linear.addIssue("TEAM-1", ["checkin", "area/gdl"]), "q1", QUESTIONS);
  linear.post(linear.addIssue("TEAM-2", ["checkin"]), "q2", QUESTIONS);
  const shown = await refresh();
  assert.deepEqual(shown.issues.map((issue) => [issue.identifier, issue.labels]), [["TEAM-1", ["checkin", "area/gdl"]], ["TEAM-2", ["checkin"]]]);
  const tagged = await askId(harness, ["--question", "Ship gdl?", "--label", "area/gdl"]);
  await askId(harness, ["--question", "Lunch?"]);

  const listed = JSON.parse((await harness.behavior.runCli(["questions", "--cached", "--json", "--label", "AREA/gdl"])).stdout) as Panel;
  assert.deepEqual(listed.issues.map((issue) => issue.identifier), ["TEAM-1"]);
  assert.deepEqual(listed.asks.map((row) => row.id), [tagged]);
  const text = await harness.behavior.runCli(["questions", "--cached", "--label", "area/gdl"]);
  assert.match(text.stdout, /TEAM-1 {2}Title of TEAM-1 {2}\[check-in\], labels checkin, area\/gdl\n/);
  assert.doesNotMatch(text.stdout, /TEAM-2/);
});

test("a question matches any label named by default, every one with --match all, and another --match is refused", async () => {
  const { harness } = await setup();
  const both = await askId(harness, ["--question", "Ship it?", "--label", "infra"]);
  const one = await askId(harness, ["--question", "Rename it?", "--label", "release"]);
  await askId(harness, ["--question", "Lunch?", "--label", "other"]);
  const ids = async (...args: string[]) =>
    (JSON.parse((await harness.behavior.runCli(["questions", "--cached", "--json", "--label", "release", "--label", "infra", ...args])).stdout) as Panel).asks
      .map((row) => row.id)
      .sort();
  assert.deepEqual(await ids(), [both, one].sort(), "any of, by default");
  assert.deepEqual(await ids("--match", "any"), [both, one].sort());
  assert.deepEqual(await ids("--match", "all"), [], "no question has two labels now");
  const all = await harness.behavior.runCli(["questions", "--cached", "--label", "nope", "--label", "other", "--match", "all"]);
  assert.match(all.stdout, /No open bb questions with the labels nope and other\./);
  const refused = await harness.behavior.runCli(["questions", "--cached", "--label", "release", "--match", "some"]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /--match takes any or all/);
});

test("asking the same open question again with other labels returns its id and keeps its first labels", async () => {
  const { harness } = await setup();
  const first = await askId(harness, ["--question", "Ship it?", "--label", "release"]);
  const again = await ask(harness, ["--question", "Ship it?", "--label", "other", "--json"]);
  assert.deepEqual({ ...(JSON.parse(again.stdout) as object), warnings: undefined }, { id: first, existing: true, warnings: undefined });
  assert.deepEqual((await list(harness)).asks.map((row) => row.labels), [["release"]]);
});

test("ask refuses a label that is empty, too long, or holds a control character, and too many labels", async () => {
  const { harness } = await setup();
  for (const labels of [[" "], ["x".repeat(81)], ["two\nlines"], ["a", "b"]]) {
    const refused = await ask(harness, ["--question", "Ship it?", ...labels.flatMap((label) => ["--label", label])]);
    assert.equal(refused.exitCode, 1, JSON.stringify(labels));
    assert.match(refused.stderr, /the label is empty|over 80 characters|control character|exactly 1 label/, JSON.stringify(labels));
  }
  assert.deepEqual((await list(harness)).asks, []);
});

test("ask refuses without a thread, for an unknown thread, a bad issue, an empty question, or a bad recommendation", async () => {
  const { harness } = await setup();
  const none = await ask(harness, ["--question", "Who asks?"], null);
  assert.equal(none.exitCode, 1);
  assert.match(none.stderr, /--thread/);
  harness.inspection.sdk.stub("threads.get", async () => {
    throw new Error("thread not found");
  });
  const gone = await ask(harness, ["--question", "Anyone?"], "thr_gone");
  assert.equal(gone.exitCode, 1);
  assert.match(gone.stderr, /No bb thread thr_gone/);
  harness.inspection.sdk.stub("threads.get", async () => ({ id: "thr_asker", title: "Asker", titleFallback: null, environmentId: null }));
  for (const [args, problem] of [
    [["--question", "x", "--issue", "team-1"], /not an issue identifier/],
    [["--question", "  "], /the question is empty/],
    [["--question", "x", "--option", "a", "--option", "b", "--recommend", "C"], /there is no option C to recommend/],
    [["--question", "x", "--thread", "not-a-thread"], /not a bb thread id/],
  ] as const) {
    const result = await ask(harness, [...args]);
    assert.equal(result.exitCode, 1, args.join(" "));
    assert.match(result.stderr, problem);
  }
  assert.deepEqual((await list(harness)).asks, []);
});

test("asked questions survive a plugin reload", async () => {
  const { harness, factory } = await setup();
  const id = await askId(harness, ["--question", "Still here after a restart?"]);
  const reloaded = await harness.lifecycle.reload(factory);
  assert.deepEqual((await list(reloaded.harness)).asks.map((open) => open.id), [id]);
});

test("only the asking thread withdraws its question, and only while it is open", async () => {
  const { harness } = await setup();
  const id = await askId(harness, ["--question", "Withdraw me?"]);
  const other = await harness.behavior.runCli(["withdraw", id], { threadId: "thr_other" });
  assert.equal(other.exitCode, 1);
  assert.match(other.stderr, /asked by another thread/);
  const own = await harness.behavior.runCli(["withdraw", id], { threadId: "thr_asker" });
  assert.equal(own.exitCode, 0, own.stderr);
  assert.match(own.stdout, new RegExp(`Withdrew ${id}`));
  assert.deepEqual((await list(harness)).asks, []);
  const twice = await harness.behavior.runCli(["withdraw", id], { threadId: "thr_asker" });
  assert.match(twice.stderr, /is not open/);
  const answered = await rejection(harness.behavior.callRpc("asks.answer", { id, option: null, text: "Too late." }));
  assert.equal(answered.code, "conflict");
});

test("outside a thread, --thread names the asking thread; inside one, it must name the caller", async () => {
  const { harness } = await setup();
  const first = await askId(harness, ["--question", "First?"]);
  const second = await askId(harness, ["--question", "Second?"]);
  const own = await harness.behavior.runCli(["withdraw", first, "--thread", "thr_asker"], { threadId: "thr_asker" });
  assert.equal(own.exitCode, 0, own.stderr);
  const terminal = await harness.behavior.runCli(["withdraw", second, "--thread", "thr_asker"], {});
  assert.equal(terminal.exitCode, 0, terminal.stderr);
  assert.deepEqual((await list(harness)).asks, []);
});

test("an answer goes to the asking thread as a queued message quoting the question and the answer", async () => {
  const { harness, sends } = await setup();
  const id = await askId(harness, ["--question", "Ship it?\nIt touches `the router`.", "--option", "Yes.", "--option", "No."]);
  const asked = asAsk((await list(harness)).asks[0]!);
  const answer = { option: "B", text: "Soak until Friday." };
  const result = await harness.behavior.callRpc("asks.answer", { id, ...answer });
  assert.deepEqual(result, { id, delivered: true, deliveryError: null, record: "none", recordError: null });
  assert.deepEqual(sends, [{ threadId: "thr_asker", mode: "queue-if-active", input: [{ type: "text", text: askDelivery(asked, answer), mentions: [] }] }]);
  const panel = await list(harness);
  assert.deepEqual([panel.asks, panel.undelivered], [[], []]);
  assert.equal((await rejection(harness.behavior.callRpc("asks.answer", { id, option: "A", text: "" }))).code, "conflict");
  const other = await askId(harness, ["--question", "Pick one?", "--option", "Yes."]);
  const bad = await rejection(harness.behavior.callRpc("asks.answer", { id: other, option: "C", text: "" }));
  assert.equal(bad.code, "invalid");
  assert.match(bad.message, /there is no option C/);
  assert.equal((await rejection(harness.behavior.callRpc("asks.answer", { id: "bbq_missing000", option: null, text: "x" }))).code, "not_found");
});

test("a failed send keeps the answer as undelivered, and a retry delivers it once", async () => {
  const { harness, sends } = await setup();
  const id = await askId(harness, ["--question", "Ship it?"]);
  harness.inspection.sdk.stub("threads.send", async () => {
    throw new Error("thread thr_asker was deleted");
  });
  const result = (await harness.behavior.callRpc("asks.answer", { id, option: null, text: "Yes." })) as { delivered: boolean; deliveryError: string };
  assert.equal(result.delivered, false);
  assert.match(result.deliveryError, /was deleted/);
  const failed = (await list(harness)).undelivered;
  assert.deepEqual(
    failed.map((row) => [row.source, row.ref, row.threadId, row.label, row.state, row.attempts]),
    [["ask", id, "thr_asker", id, "failed", 1]],
  );
  harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    sends.push(args as (typeof sends)[number]);
    return {};
  });
  assert.deepEqual(await harness.behavior.callRpc("deliveries.retry", { id: failed[0]!.id }), { delivered: true, error: null });
  assert.deepEqual((await list(harness)).undelivered, []);
  assert.deepEqual(await harness.behavior.callRpc("deliveries.retry", { id: failed[0]!.id }), { delivered: true, error: null });
  assert.equal(sends.length, 1, "a delivered answer is not sent again");
});

test("an answer whose thread is archived can be dismissed: it leaves the page and is never sent", async () => {
  const { harness, sends } = await setup();
  const id = await askId(harness, ["--question", "Ship it?"]);
  harness.inspection.sdk.stub("threads.send", async () => {
    throw new Error("HTTP 409: Thread is archived");
  });
  await harness.behavior.callRpc("asks.answer", { id, option: null, text: "Yes." });
  const failed = (await list(harness)).undelivered;
  assert.deepEqual(failed.map((row) => [row.ref, row.state, row.error]), [[id, "failed", "HTTP 409: Thread is archived"]]);
  assert.deepEqual(await harness.behavior.callRpc("deliveries.dismiss", { id: failed[0]!.id }), { dismissed: true });
  assert.deepEqual((await list(harness)).undelivered, []);

  harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    sends.push(args as (typeof sends)[number]);
    return {};
  });
  // A page that still shows the row cannot send it.
  assert.deepEqual(await harness.behavior.callRpc("deliveries.retry", { id: failed[0]!.id }), { delivered: false, error: "HTTP 409: Thread is archived" });
  assert.equal(sends.length, 0, "a dismissed answer is never sent");
  assert.deepEqual(await harness.behavior.callRpc("deliveries.dismiss", { id: failed[0]!.id }), { dismissed: false });
});

test("a record that will not post can be dismissed too, and is never posted", async () => {
  const { harness, linear } = await setup({ key: null });
  const id = await askId(harness, ["--question", "Use the org id?", "--issue", "TEAM-12"]);
  await harness.behavior.callRpc("asks.answer", { id, option: null, text: "Yes." });
  assert.deepEqual((await list(harness)).unposted.map((row) => row.askId), [id]);
  assert.deepEqual(await harness.behavior.callRpc("records.dismiss", { askId: id }), { dismissed: true });
  assert.deepEqual((await list(harness)).unposted, []);
  await harness.behavior.setSettings({ linearApiKey: KEY });
  const issue = linear.addIssue("TEAM-12", ["checkin"]);
  await harness.behavior.callRpc("records.retry", { askId: id });
  assert.equal(issue.comments.length, 0, "a dismissed record is never posted");
  assert.deepEqual(await harness.behavior.callRpc("records.dismiss", { askId: id }), { dismissed: false });
});

test("an answer to a question that names an issue is recorded there once, and closes no block", async () => {
  const { harness, linear, refresh } = await setup();
  const issue = linear.addIssue("TEAM-12", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS);
  await refresh();
  const id = await askId(harness, ["--question", "Use the org id?", "--option", "Yes.", "--option", "No.", "--issue", "TEAM-12"]);
  const asked = asAsk((await list(harness)).asks[0]!);
  const result = await harness.behavior.callRpc("asks.answer", { id, option: "A", text: "" });
  assert.deepEqual(result, { id, delivered: true, deliveryError: null, record: "posted", recordError: null });
  const record = issue.comments.at(-1)!;
  assert.equal(record.body, askRecord(asked, { option: "A", text: "" }));
  assert.equal(record.id, answerCommentId("uuid-TEAM-12", record.body));
  assert.equal(linear.calls.filter((call) => call.startsWith("createComment")).length, 1);
  assert.deepEqual((await refresh()).issues.map((open) => [open.identifier, open.blocks.map((block) => block.commentId)]), [["TEAM-12", ["q1"]]]);
});

test("a record that fails is kept, listed, and posted by a retry", async () => {
  const { harness, linear } = await setup({ key: null });
  const id = await askId(harness, ["--question", "Use the org id?", "--issue", "TEAM-12"]);
  const result = (await harness.behavior.callRpc("asks.answer", { id, option: null, text: "Yes." })) as { record: string; recordError: string };
  assert.equal(result.record, "failed");
  assert.match(result.recordError, /API key is not set/);
  assert.deepEqual((await list(harness)).unposted.map((row) => [row.askId, row.issue, row.state]), [[id, "TEAM-12", "failed"]]);
  await harness.behavior.setSettings({ linearApiKey: KEY });
  const issue = linear.addIssue("TEAM-12", ["checkin"]);
  assert.deepEqual(await harness.behavior.callRpc("records.retry", { askId: id }), { posted: true, error: null });
  assert.equal(issue.comments.length, 1);
  assert.deepEqual((await list(harness)).unposted, []);
  assert.deepEqual(await harness.behavior.callRpc("records.retry", { askId: id }), { posted: true, error: null });
  assert.equal(issue.comments.length, 1, "a posted record is not posted again");
});

test("answering a Linear block also delivers the answer to the thread that signed it", async () => {
  const { harness, linear, refresh, sends } = await setup();
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS);
  const shown = await refresh();
  const result = (await harness.behavior.callRpc("questions.answer", {
    issueId: issue.id,
    blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }],
  })) as { notified: unknown };
  assert.deepEqual(result.notified, [{ threadId: "thr_test1", delivered: true, error: null }]);
  const posted = issue.comments.at(-1)!;
  assert.deepEqual(sends, [{ threadId: "thr_test1", mode: "queue-if-active", input: [{ type: "text", text: blockDelivery("TEAM-1", posted.id, posted.body), mentions: [] }] }]);
});

test("a resubmitted Linear answer that already landed counts as posted, and is delivered once", async () => {
  const { harness, linear, refresh, sends } = await setup();
  const issue = linear.addIssue("TEAM-1", ["needs-decision"]);
  linear.post(issue, "q1", QUESTIONS);
  const shown = await refresh();
  const input = {
    issueId: issue.id,
    blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }],
  };
  const createComment = linear.createComment.bind(linear);
  const pending: Array<Parameters<typeof linear.createComment>[0]> = [];
  linear.createComment = async (args) => {
    pending.push(args);
    throw new LinearError("timeout", "Linear did not answer within 30 s.");
  };
  await rejection(harness.behavior.callRpc("questions.answer", input));
  assert.deepEqual(sends, [], "no delivery for an answer that is not known to be posted");
  linear.createComment = createComment;
  await createComment(pending[0]!);
  const result = (await harness.behavior.callRpc("questions.answer", input)) as { commentId: string; labelRemoved: boolean; notified: unknown };
  assert.equal(result.commentId, pending[0]!.commentId);
  assert.equal(result.labelRemoved, true, "the label step that the failed try skipped runs now");
  assert.deepEqual(result.notified, [{ threadId: "thr_test1", delivered: true, error: null }]);
  await harness.behavior.callRpc("questions.answer", input);
  assert.equal(sends.length, 1, "the answer reaches the thread once");
  assert.equal(issue.comments.filter((comment) => !comment.body.startsWith("[agent:")).length, 1);
});

test("a signature that is not a bb thread id gets no delivery", async () => {
  const { harness, linear, refresh, sends } = await setup();
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS.replace("thr_test1", "session-42"));
  const shown = await refresh();
  const result = (await harness.behavior.callRpc("questions.answer", {
    issueId: issue.id,
    blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }],
  })) as { notified: unknown };
  assert.deepEqual(result.notified, []);
  assert.deepEqual(sends, []);
});

test("a new bb question is announced once, beside new Linear blocks", async () => {
  // Notices sort by time, then id. A minute apart, the two cannot share a millisecond and fall back to their ids.
  const { harness, linear, refresh, claim } = await setup({ now: () => Date.now() + 60_000 });
  linear.post(linear.addIssue("TEAM-1", ["checkin"]), "q1", QUESTIONS);
  await refresh();
  const id = await askId(harness, ["--question", "Ship it?\nDetails follow."]);
  const notices = (await claim()).notifications;
  assert.deepEqual(
    notices.map((notice) => [notice.source, notice.id, notice.label, notice.questionCount, notice.preview]),
    [
      ["linear", "q1", "TEAM-1", 1, "Which scale do estimates use?"],
      ["ask", id, "Title of thr_asker", 1, "Ship it?"],
    ],
  );
  assert.deepEqual((await claim()).notifications, []);
  await harness.behavior.setSettings({ notify: false });
  await askId(harness, ["--question", "Quiet?"]);
  await harness.behavior.setSettings({ notify: true });
  assert.deepEqual((await claim()).notifications, [], "a question asked while notifications were off stays quiet");
});

test("without a Linear key, asked questions still list, and the CLI says Linear is not set up", async () => {
  const { harness } = await setup({ key: null });
  const id = await askId(harness, ["--question", "Works without Linear?"]);
  const panel = await list(harness);
  assert.equal(panel.configured, false);
  assert.deepEqual(panel.asks.map((open) => open.id), [id]);
  const cli = await harness.behavior.runCli(["questions"]);
  assert.equal(cli.exitCode, 1);
  assert.match(cli.stdout, new RegExp(id));
  assert.match(cli.stderr, /Linear API key is not set/);
});

test("bb sgc questions prints asked questions and the answers that did not go out", async () => {
  const { harness } = await setup();
  const id = await askId(harness, ["--question", "Ship it?", "--option", "Yes.", "--option", "No.", "--issue", "TEAM-12"]);
  const listed = await harness.behavior.runCli(["questions"]);
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(`${id} {2}from Title of thr_asker \\(thr_asker\\), asked \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC, issue TEAM-12`));
  assert.match(listed.stdout, /Ship it\?\n\s+A \(recommended\): Yes\.\n\s+B: No\./);
  harness.inspection.sdk.stub("threads.send", async () => {
    throw new Error("thread is archived");
  });
  await harness.behavior.callRpc("asks.answer", { id, option: "A", text: "" });
  const after = await harness.behavior.runCli(["questions"]);
  assert.match(after.stdout, new RegExp(`Answers not delivered:\\n\\s+${id} to thr_asker: thread is archived \\(1 try\\)`));
  assert.match(after.stdout, new RegExp(`Records not posted to Linear:\\n\\s+${id} on TEAM-12: Linear has no issue TEAM-12\\.`));
});

/** Answer q1 on a check-in issue that the steward in thr_test1 signed. */
async function answerInput(linear: Awaited<ReturnType<typeof setup>>["linear"], refresh: () => Promise<Panel | import("./lib/contract.ts").Snapshot>) {
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS);
  const shown = await refresh();
  return { issue, input: { issueId: issue.id, blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }] } };
}

test("the page's letters answer a Linear question that has no options: A is the note, B pauses", async () => {
  const { harness, linear, refresh } = await setup();
  const body = (question: string, ...rest: string[]) => ["[agent:claude-code thr_test1] Questions 2026-01-05", `Q1. ${question}`, ...rest].join("\n");
  const noteIssue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(noteIssue, "q1", body("Anything else?"));
  const pauseIssue = linear.addIssue("TEAM-2", ["checkin"]);
  linear.post(pauseIssue, "q2", body("Which project goes first?", "- A (recommended): The router.", "- B: The cells."));
  const shown = await refresh();
  const ask = (issueId: string, blockId: string, option: string, text: string) => ({
    issueId,
    blocks: [{ blockId, revision: revisionOf(shown, blockId), answers: [{ number: 1, option, text }] }],
  });

  const empty = await rejection(harness.behavior.callRpc("questions.answer", ask(noteIssue.id, "q1", "A", "  ")));
  assert.equal(empty.code, "invalid");
  assert.match(empty.message, /"Answer in the note below" takes an answer in the note/);
  assert.equal(noteIssue.comments.length, 1, "an empty note posts nothing");

  await harness.behavior.callRpc("questions.answer", ask(noteIssue.id, "q1", "A", "Ship Friday."));
  assert.match(noteIssue.comments.at(-1)!.body, /Q1\.\n> Ship Friday\./);

  await harness.behavior.callRpc("questions.answer", ask(pauseIssue.id, "q2", "C", ""));
  assert.ok(pauseIssue.comments.at(-1)!.body.includes(`Q1. C: ${PAUSE_OPTION}`), pauseIssue.comments.at(-1)!.body);
});

test("a Linear card whose source block uses every letter adds no choice past Z", async (t) => {
  const { harness, linear, refresh } = await setup();
  t.after(() => harness.lifecycle.dispose());
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  const options = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => `- ${letter}: Route ${letter}.`);
  linear.post(issue, "q1", ["[agent:codex thr_test1] Questions", "Q1. Which route?", ...options].join("\n"));
  const shown = await refresh();
  const block = shown.issues[0]!.blocks[0]!;
  const question = block.format === "parsed" ? block.questions[0]! : null;
  assert.deepEqual(
    cardChoices(question?.options ?? []).map((choice) => choice.letter),
    [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"],
    "all 26 letters are the asker's, so the card adds no Pause rather than letter it [",
  );
  const input = questionAnswerInput(issue.id, block, question?.number ?? null, { option: "Z", text: "" });
  assert.ok(input);
  await harness.behavior.callRpc("questions.answer", input);
  assert.ok(issue.comments.at(-1)!.body.includes("Q1. Z: Route Z."), issue.comments.at(-1)!.body);
});

test("a block not in the question format takes the page's letters too: A the note, B Pause", async () => {
  const { harness, linear, refresh } = await setup();
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "r1", "[agent:codex thr_test1] Questions\nfree form, no Q1 line");
  const shown = await refresh();
  const answer = (option: string, text: string) => ({ issueId: issue.id, blocks: [{ blockId: "r1", revision: revisionOf(shown, "r1"), answers: [], text, option }] });

  const empty = await rejection(harness.behavior.callRpc("questions.answer", answer("A", " ")));
  assert.equal(empty.code, "invalid");
  assert.match(empty.message, /"Answer in the note below" takes an answer in the note/);
  assert.equal(issue.comments.length, 1, "an empty note posts nothing");

  await harness.behavior.callRpc("questions.answer", answer("A", "Ship Friday."));
  assert.match(issue.comments.at(-1)!.body, /\n\n> Ship Friday\.$/);

  const second = linear.addIssue("TEAM-2", ["checkin"]);
  linear.post(second, "r2", "[agent:codex thr_test1] Questions\nfree form, no Q1 line");
  const again = await refresh();
  await harness.behavior.callRpc("questions.answer", { issueId: second.id, blocks: [{ blockId: "r2", revision: revisionOf(again, "r2"), answers: [], text: "Stop before the migration.", option: "B" }] });
  const body = second.comments.at(-1)!.body;
  assert.ok(body.endsWith(`\n\nB: ${PAUSE_OPTION}\n> Stop before the migration.`), body);
});

/** The comment id the server asked Linear to create. */
function createdId(calls: readonly string[]): string {
  const call = calls.find((entry) => entry.startsWith("createComment "));
  assert.ok(call !== undefined, "an answer was posted");
  return call.split(" ")[2]!;
}

test("a restart while an answer posts still delivers it once the answer is on Linear", async () => {
  const { harness, linear, refresh, sends, factory } = await setup();
  const { input } = await answerInput(linear, refresh);
  let stored!: () => void;
  let resume!: () => void;
  const atReply = new Promise<void>((resolve) => { stored = resolve; });
  const reply = new Promise<void>((resolve) => { resume = resolve; });
  const create = linear.createComment.bind(linear);
  linear.createComment = async (args) => {
    const id = await create(args);
    stored();
    await reply;
    return id;
  };
  const posting = harness.behavior.callRpc("questions.answer", input).catch(() => undefined);
  await atReply;
  let replacement: Awaited<ReturnType<typeof harness.lifecycle.reload>>;
  try {
    replacement = await harness.lifecycle.reload(factory);
  } finally {
    resume();
    await posting;
  }
  replacement.harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    sends.push(args as (typeof sends)[number]);
    return {};
  });
  const after = (await replacement.harness.behavior.callRpc("questions.refresh", null)) as Panel;
  await replacement.harness.behavior.callRpc("questions.refresh", null);
  await replacement.harness.lifecycle.dispose();
  assert.deepEqual(sends.map((send) => send.threadId), ["thr_test1"], "the restarted plugin sends the answer, once");
  assert.deepEqual(after.undelivered, []);
});

test("an answer whose post failed unclearly is delivered if it lands late, and its delivery is not listed before", async () => {
  const { harness, linear, refresh, sends } = await setup();
  const { issue, input } = await answerInput(linear, refresh);
  linear.createFaultKind = "timeout";
  linear.createFaults = ["dropped", "dropped"];
  const failed = await rejection(harness.behavior.callRpc("questions.answer", input));
  assert.match(failed.message, /socket hang up/);
  const waiting = await refresh();
  assert.equal(sends.length, 0, "nothing is sent while the answer is not on Linear");
  assert.deepEqual((waiting as Panel).undelivered, [], "a held delivery is not listed");
  linear.post(issue, createdId(linear.calls), "the late write");
  await refresh();
  await refresh();
  assert.deepEqual(sends.map((send) => send.threadId), ["thr_test1"], "the late answer is sent, once");
});

test("the deliveries of an answer that never posted are dropped after the post window", async () => {
  for (const postWindowMs of [undefined, 0]) {
    const { harness, linear, refresh } = await setup(postWindowMs === undefined ? {} : { postWindowMs });
    const { issue, input } = await answerInput(linear, refresh);
    linear.createFaults = ["dropped", "dropped"];
    await rejection(harness.behavior.callRpc("questions.answer", input));
    // Off the label, the issue is read only to settle its held answer.
    issue.labels = [];
    await refresh();
    linear.calls = [];
    await refresh();
    const checks = linear.calls.filter((call) => call === `listComments ${issue.id}`).length;
    assert.equal(checks, postWindowMs === 0 ? 0 : 1, postWindowMs === 0 ? "dropped after the window" : "kept inside the window");
  }
});

test("queue review F11: repeating an answer submission does not retry an uncertain thread send", async () => {
  const { harness, linear, refresh, sends } = await setup();
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS);
  const shown = await refresh();
  const input = {
    issueId: issue.id,
    blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }],
  };
  harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    sends.push(args as (typeof sends)[number]);
    throw new Error("The message arrived, but the send reply was lost.");
  });
  const first = (await harness.behavior.callRpc("questions.answer", input)) as { notified: Array<{ delivered: boolean }> };
  assert.equal(first.notified[0]!.delivered, false);
  assert.equal((await list(harness)).undelivered.length, 1);

  // Repeating the original request after a lost RPC reply is not consent to retry a send.
  await harness.behavior.callRpc("questions.answer", input);
  assert.equal(issue.comments.length, 2, "the Linear answer is still posted only once");
  assert.equal(sends.length, 1, "only deliveries.retry may repeat an uncertain send");
});

test("queue review F12: a restart after posting a Linear answer keeps its unsent delivery", async () => {
  const { harness, linear, refresh, sends, factory } = await setup();
  const issue = linear.addIssue("TEAM-1", ["needs-decision"]);
  linear.post(issue, "q1", QUESTIONS);
  const shown = await refresh();
  let reached!: () => void;
  let release!: () => void;
  const atLabelReply = new Promise<void>((resolve) => { reached = resolve; });
  const labelReply = new Promise<void>((resolve) => { release = resolve; });
  const removeLabel = linear.removeLabel.bind(linear);
  linear.removeLabel = async (args) => {
    await removeLabel(args);
    reached();
    await labelReply;
  };
  const posting = harness.behavior.callRpc("questions.answer", {
    issueId: issue.id,
    blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }],
  }).catch(() => undefined);
  await atLabelReply;
  assert.equal(issue.comments.length, 2, "the answer has committed to Linear");
  assert.deepEqual(sends, [], "the thread send has not started");
  let replacement: Awaited<ReturnType<typeof harness.lifecycle.reload>>;
  try {
    replacement = await harness.lifecycle.reload(factory);
  } finally {
    release();
    await posting;
  }
  const after = (await replacement.harness.behavior.callRpc("questions.refresh", null)) as Panel;
  await replacement.harness.lifecycle.dispose();
  assert.deepEqual(after.issues, [], "the posted answer closed its question block");
  assert.deepEqual(after.undelivered.map((row) => row.threadId), ["thr_test1"], "the unsent answer must remain available for manual delivery");
});

test("queue review F13: a caller cannot withdraw another thread's question through --thread", async () => {
  const { harness } = await setup();
  const id = await askId(harness, ["--question", "Keep this question open?"], "thr_asker");
  const ordinary = await harness.behavior.runCli(["withdraw", id], { threadId: "thr_other" });
  assert.equal(ordinary.exitCode, 1, "a different calling thread is refused without the override");
  const forged = await harness.behavior.runCli(["withdraw", id, "--thread", "thr_asker"], { threadId: "thr_other" });
  assert.equal(forged.exitCode, 1, "--thread must not replace the known calling thread");
  assert.deepEqual((await list(harness)).asks.map((row) => row.id), [id]);
});

test("queue review F14: concurrent asks preserve dedupe and both queue caps", async (t) => {
  await t.test("the same open question has one id", async () => {
    const { harness } = await setup();
    const ids = await Promise.all([
      askId(harness, ["--question", "One decision?", "--option", "Yes."]),
      askId(harness, ["--question", "One decision?", "--option", "Yes."]),
    ]);
    assert.equal(new Set(ids).size, 1, "concurrent repetitions must return the same question id");
  });
  await t.test("a thread has at most ten open questions", async () => {
    const { harness } = await setup();
    for (let n = 0; n < 9; n += 1) await askId(harness, ["--question", `Seed ${n}?`]);
    const results = await Promise.all([
      ask(harness, ["--question", "Concurrent A?"]),
      ask(harness, ["--question", "Concurrent B?"]),
    ]);
    assert.equal(results.filter((result) => result.exitCode === 0).length, 1, "only one remaining thread slot may be claimed");
    assert.equal((await list(harness)).asks.length, 10);
  });
  await t.test("all threads have at most fifty open questions", async () => {
    const { harness } = await setup();
    for (let n = 0; n < 49; n += 1) await askId(harness, ["--question", `Seed ${n}?`], `thr_cap${Math.floor(n / 10)}`);
    const results = await Promise.all([
      ask(harness, ["--question", "Concurrent A?"], "thr_global1"),
      ask(harness, ["--question", "Concurrent B?"], "thr_global2"),
    ]);
    assert.equal(results.filter((result) => result.exitCode === 0).length, 1, "only one remaining global slot may be claimed");
    assert.equal((await list(harness)).asks.length, 50);
  });
});

test("queue review F15: a signature edit cannot retarget a saved Linear answer", async (t) => {
  for (const submittedBeforeEdit of [false, true]) {
    await t.test(submittedBeforeEdit ? "resubmit after the first answer" : "first submit from the stale page", async () => {
      const { harness, linear, refresh, sends } = await setup();
      const issue = linear.addIssue("TEAM-1", ["checkin"]);
      linear.post(issue, "q1", QUESTIONS);
      const shown = await refresh();
      const input = {
        issueId: issue.id,
        blocks: [{ blockId: "q1", revision: revisionOf(shown, "q1"), answers: [{ number: 1, option: "A", text: "" }] }],
      };
      if (submittedBeforeEdit) await harness.behavior.callRpc("questions.answer", input);
      const before = sends.map((send) => send.threadId);
      issue.comments[0]!.body = QUESTIONS.replace("thr_test1", "thr_other");
      issue.updatedAt = linear.tick();
      try {
        await harness.behavior.callRpc("questions.answer", input);
      } catch (error) {
        assert.equal((error as { code?: string }).code, "conflict");
      }
      assert.deepEqual(sends.map((send) => send.threadId), before, "changing only the signature must not send a saved answer to a new thread");
    });
  }
});

test("queue review F16: a bb record containing a quoted answer header closes no Linear block", async () => {
  const { harness, linear, refresh } = await setup();
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS);
  const shown = await refresh();
  const quoted = `Answers to the questions of 2026-01-05 (block q1 rev ${revisionOf(shown, "q1")})`;
  const id = await askId(harness, [
    "--question", `May I use this proposed reply?\n\n${quoted}\n\nQ1. A`,
    "--issue", issue.identifier,
  ]);
  const answer = (await harness.behavior.callRpc("asks.answer", {
    id, option: null, text: "No. Leave the original Linear decision open.",
  })) as { record: string };
  assert.equal(answer.record, "posted");
  assert.ok(issue.comments.at(-1)!.body.startsWith(`Answer to bb question ${id} `));
  assert.ok(issue.comments.at(-1)!.body.includes(quoted), "the record must preserve the quoted question");
  const after = await refresh();
  assert.deepEqual(after.issues.flatMap((open) => open.blocks.map((block) => block.commentId)), ["q1"], "a bb record must not interpret quoted headers as answers to Linear blocks");
});

test("queue review F17: a new post attempt gets its own delivery window", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { harness, linear, refresh, sends, factory } = await setup();
  const { issue, input } = await answerInput(linear, refresh);
  linear.createFaults = ["dropped", "dropped"];
  await rejection(harness.behavior.callRpc("questions.answer", input));
  assert.equal(issue.comments.length, 1, "the first submission never posted");

  now += 9 * 60_000 + 50_000;
  let reached!: () => void;
  let resume!: () => void;
  const atWrite = new Promise<void>((resolve) => { reached = resolve; });
  const reply = new Promise<void>((resolve) => { resume = resolve; });
  const create = linear.createComment.bind(linear);
  linear.createComment = async (args) => {
    reached();
    await reply;
    return create(args);
  };
  const posting = harness.behavior.callRpc("questions.answer", input).catch(() => undefined);
  await atWrite;
  const replacement = await harness.lifecycle.reload(factory);
  replacement.harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    sends.push(args as (typeof sends)[number]);
    return {};
  });
  try {
    now += 15_000;
    await replacement.harness.behavior.callRpc("questions.refresh", null);
    now += 5_000;
    resume();
    await posting;
    const after = (await replacement.harness.behavior.callRpc("questions.refresh", null)) as Panel;
    assert.equal(issue.comments.length, 2, "the new post lands twenty seconds after it starts");
    assert.deepEqual(after.issues, [], "the posted answer closes its block");
    assert.equal(sends.length + after.undelivered.length, 1, "the fresh post must deliver its answer or list it for retry");
  } finally {
    resume();
    await posting;
    await replacement.harness.lifecycle.dispose();
  }
});

test("queue review F18: a recovery send leaves the Linear lock free for answers", async () => {
  const { harness, linear, refresh, sends } = await setup();
  const first = linear.addIssue("TEAM-1", ["checkin"]);
  const second = linear.addIssue("TEAM-2", ["checkin"]);
  linear.post(first, "q1", QUESTIONS);
  linear.post(second, "q2", QUESTIONS.replace("thr_test1", "thr_test2"));
  const shown = await refresh();
  const input = (issueId: string, blockId: string) => ({
    issueId,
    blocks: [{ blockId, revision: revisionOf(shown, blockId), answers: [{ number: 1, option: "A", text: "" }] }],
  });
  const create = linear.createComment.bind(linear);
  let delayed!: Parameters<typeof linear.createComment>[0];
  linear.createComment = async (args) => {
    delayed = args;
    return create(args);
  };
  linear.createFaults = ["dropped", "dropped"];
  await rejection(harness.behavior.callRpc("questions.answer", input(first.id, "q1")));
  linear.createComment = create;
  await create(delayed);

  let recoverySignal: AbortSignal | undefined;
  const listComments = linear.listComments.bind(linear);
  linear.listComments = async (id, signal?: AbortSignal) => {
    if (id === first.id && signal !== undefined) recoverySignal = signal;
    return listComments(id);
  };
  let reached!: () => void;
  let resume!: () => void;
  const atSend = new Promise<void>((resolve) => { reached = resolve; });
  const sendReply = new Promise<void>((resolve) => { resume = resolve; });
  harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    const send = args as (typeof sends)[number];
    sends.push(send);
    if (send.threadId === "thr_test1") {
      reached();
      await sendReply;
    }
    return {};
  });
  const polling = refresh();
  await atSend;
  let done = false;
  const posting = harness.behavior.callRpc("questions.answer", input(second.id, "q2")).then(() => { done = true; });
  let beforeRelease = false;
  let aborted = false;
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    beforeRelease = done;
    aborted = recoverySignal?.aborted ?? false;
  } finally {
    resume();
    await Promise.all([posting, polling]);
  }
  assert.equal(beforeRelease, true, `the other answer waits for a thread send even after writeFirst (poll aborted: ${aborted})`);
});

const STEWARD = "thr_steward";
const WITHDRAW_TOOL = "sgc_withdraw_question";

/** `bb sgc withdraw` from a thread; null runs it outside any thread. */
function withdraw(harness: Harness, args: string[], threadId: string | null) {
  return harness.behavior.runCli(["withdraw", ...args], threadId === null ? {} : { threadId });
}

/** The steward's agent tool, called as the agent session of `threadId` would call it. */
async function stewardWithdraw(harness: Harness, id: string, reason: string, threadId = STEWARD) {
  const result = await harness.behavior.callAgentTool(WITHDRAW_TOOL, { id, reason }, { threadId });
  if (typeof result === "string") return { refused: false, text: result };
  return { refused: result.isError === true, text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("") };
}

test("the steward withdraws another thread's question with a reason: the asker is told and the issue records it", async () => {
  const { harness, linear, refresh, sends } = await setup();
  await harness.behavior.setSettings({ stewardThread: STEWARD });
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  linear.post(issue, "q1", QUESTIONS);
  await refresh();
  const id = await askId(harness, ["--question", "Ship the cache change today?", "--option", "Yes.", "--issue", "TEAM-1"]);
  const result = await stewardWithdraw(harness, id, "The cache change shipped yesterday.");
  assert.equal(result.refused, false, result.text);
  assert.equal(result.text, `Withdrew ${id}.\nTold thr_asker.\nRecorded it on TEAM-1.`);
  assert.deepEqual((await list(harness)).asks, [], "the page no longer shows it");

  assert.deepEqual(sends.map((send) => [send.threadId, send.mode]), [["thr_asker", "queue-if-active"]]);
  const notice = sends[0]!.input[0]!.text;
  assert.ok(notice.startsWith(`[sgc-steward] Withdrawn ${id}\n`), notice);
  assert.match(notice, /The cache change shipped yesterday\./);
  assert.match(notice, /Ship the cache change today\?/);

  const record = issue.comments.at(-1)!.body;
  assert.ok(record.startsWith(`Answer to bb question ${id} from thread thr_asker `), record);
  assert.match(record.split("\n")[0]!, /: withdrawn$/);
  assert.match(record, new RegExp(`${STEWARD}[\\s\\S]*The cache change shipped yesterday\\.`));
  const after = await refresh();
  assert.deepEqual(after.issues.flatMap((open) => open.blocks.map((block) => block.commentId)), ["q1"], "the record closes no block");

  const late = await rejection(harness.behavior.callRpc("asks.answer", { id, option: "A", text: "" }));
  assert.equal(late.code, "conflict");
  assert.match(late.message, /withdrawn/);
});

test("only the named steward's agent session withdraws another thread's question, and only with a reason", async () => {
  const { harness, sends } = await setup();
  const tool = harness.inspection.registrations.agentTools.find((candidate) => candidate.name === WITHDRAW_TOOL)!;
  assert.deepEqual(Object.keys((tool.inputSchema as { properties: object }).properties).sort(), ["id", "reason"], "no argument names the caller");
  const id = await askId(harness, ["--question", "Still needed?"]);
  const unnamed = await stewardWithdraw(harness, id, "Stale.");
  assert.equal(unnamed.refused, true, "with no steward setting, the tool refuses every thread");
  assert.match(unnamed.text, /Only the steward thread/);

  await harness.behavior.setSettings({ stewardThread: STEWARD });
  const other = await stewardWithdraw(harness, id, "Stale.", "thr_other");
  assert.equal(other.refused, true);
  assert.match(other.text, /Only the steward thread/);
  const cli = await withdraw(harness, [id, "--reason", "Stale."], STEWARD);
  assert.equal(cli.exitCode, 1, "the CLI grants no steward power, even from the steward's thread");
  assert.match(cli.stderr, /asked by another thread/);
  const terminal = await withdraw(harness, [id, "--thread", STEWARD, "--reason", "Stale."], null);
  assert.equal(terminal.exitCode, 1, "--thread names the asker; it does not make the caller the steward");
  const blank = await stewardWithdraw(harness, id, "   ");
  assert.equal(blank.refused, true);
  assert.match(blank.text, /reason/);
  assert.deepEqual((await list(harness)).asks.map((open) => open.id), [id]);
  assert.equal(sends.length, 0);

  const own = await withdraw(harness, [id], "thr_asker");
  assert.equal(own.exitCode, 0, own.stderr);
  assert.equal(sends.length, 0, "a thread that withdraws its own question is not told");
});

test("an archived or deleted asker is not told, and the withdrawal still succeeds", async () => {
  const { harness, sends } = await setup();
  await harness.behavior.setSettings({ stewardThread: STEWARD });
  const archived = await askId(harness, ["--question", "Archived asker?"], "thr_archived");
  const gone = await askId(harness, ["--question", "Deleted asker?"], "thr_gone");
  harness.inspection.sdk.stub("threads.get", async (args: unknown) => {
    const { threadId } = args as { threadId: string };
    // How bb answers for a thread it does not know.
    if (threadId === "thr_gone") throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404, code: "thread_not_found" });
    return { id: threadId, title: `Title of ${threadId}`, titleFallback: null, environmentId: null, archivedAt: 1_800_000_000_000, deletedAt: null };
  });
  for (const [id, asker] of [[archived, "thr_archived"], [gone, "thr_gone"]] as const) {
    const result = await stewardWithdraw(harness, id, "No longer needed.");
    assert.equal(result.refused, false, result.text);
    assert.equal(result.text, `Withdrew ${id}.\nDid not tell ${asker}: the thread is archived or gone.`);
  }
  assert.equal(sends.length, 0);
  const panel = await list(harness);
  assert.deepEqual([panel.asks, panel.undelivered], [[], []], "a skipped notice is not listed");
});

test("an answer that lands while a steward withdrawal waits wins, and the withdrawal sends and records nothing", async () => {
  const { harness, linear, sends } = await setup();
  await harness.behavior.setSettings({ stewardThread: STEWARD });
  const issue = linear.addIssue("TEAM-1", ["checkin"]);
  const id = await askId(harness, ["--question", "Race?", "--option", "Yes.", "--issue", "TEAM-1"]);
  let reached!: () => void;
  let release!: () => void;
  const atCheck = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  harness.inspection.sdk.stub("threads.get", async (args: unknown) => {
    const { threadId } = args as { threadId: string };
    reached();
    await gate;
    return { id: threadId, title: `Title of ${threadId}`, titleFallback: null, environmentId: null, archivedAt: null, deletedAt: null };
  });
  const withdrawing = stewardWithdraw(harness, id, "Stale.");
  await atCheck;
  await harness.behavior.callRpc("asks.answer", { id, option: "A", text: "" });
  release();
  const lost = await withdrawing;
  assert.equal(lost.refused, true);
  assert.match(lost.text, /not open/);
  assert.deepEqual(sends.map((send) => send.input[0]!.text.split("\n")[0]), [`[sgc-steward] Answer to ${id}`], "only the answer goes out");
  assert.deepEqual(issue.comments.map((comment) => comment.body.split("\n")[0]!.endsWith(": withdrawn")), [false], "only the answer is recorded");
  const panel = await list(harness);
  assert.deepEqual([panel.undelivered, panel.unposted], [[], []]);
});

test("a withdrawal notice that fails to send is listed with a retry", async () => {
  const { harness, sends } = await setup();
  await harness.behavior.setSettings({ stewardThread: STEWARD });
  const id = await askId(harness, ["--question", "Retry me?"]);
  harness.inspection.sdk.stub("threads.send", async () => {
    throw new Error("the bb server is busy");
  });
  const result = await stewardWithdraw(harness, id, "Stale.");
  assert.equal(result.refused, false, result.text);
  assert.match(result.text, /Could not tell thr_asker: the bb server is busy/);
  const panel = await list(harness);
  assert.deepEqual(
    panel.undelivered.map((row) => [row.source, row.label, row.threadId, row.error]),
    [["withdrawal", `Withdrawal of ${id}`, "thr_asker", "the bb server is busy"]],
  );
  const cli = await harness.behavior.runCli(["questions", "--cached"]);
  assert.match(cli.stdout, new RegExp(`Withdrawal of ${id} to thr_asker: the bb server is busy`));
  harness.inspection.sdk.stub("threads.send", async (args: unknown) => {
    sends.push(args as (typeof sends)[number]);
    return {};
  });
  const retried = (await harness.behavior.callRpc("deliveries.retry", { id: panel.undelivered[0]!.id })) as { delivered: boolean };
  assert.equal(retried.delivered, true);
  assert.ok(sends[0]!.input[0]!.text.startsWith(`[sgc-steward] Withdrawn ${id}`));
});

const words = (count: number) => Array.from({ length: count }, (_, index) => `w${index}`).join(" ");

test("ask refuses what breaks a limit, with code invalid and the limit in the message", async () => {
  const { harness } = await setup();
  const refused = async (args: string[], pattern: RegExp) => {
    const result = await harness.behavior.runCli(["ask", ...args], { threadId: "thr_asker", cwd: "/work" });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, pattern);
  };
  await refused(["--question", words(81), "--label", "x"], /at most 80 words/);
  await refused(["--question", "Q?", "--label", "x"], /a question takes 1 to 3 options/);
  await refused(["--question", "Q?", "--option", "a", "--option", "b", "--option", "c", "--option", "d", "--label", "x"], /1 to 3 options/);
  await refused(["--question", "Q?", "--option", words(26), "--label", "x"], /option A is over 25 words/);
  await refused(["--question", "Q?"], /exactly 1 label/);
  await refused(["--question", "Q?", "--label", "a", "--label", "b"], /exactly 1 label/);
  assert.equal((await list(harness)).asks.length, 0, "nothing was stored");
});

test("ask checks the label against the open Linear projects after a poll, and warns before any poll has finished", async () => {
  const { harness, linear, refresh } = await setup();
  linear.projects = ["Operator tooling: lean restart", "Old work"];
  const before = await ask(harness, ["--question", "Early?", "--label", "Whatever", "--json"]);
  assert.equal(before.exitCode, 0, before.stderr);
  assert.match((JSON.parse(before.stdout) as { warnings: string[] }).warnings[0]!, /not checked/);
  await refresh();
  const known = await ask(harness, ["--question", "Known?", "--label", "operator TOOLING: lean restart", "--json"]);
  assert.deepEqual(Object.keys(JSON.parse(known.stdout) as object).sort(), ["existing", "id"], "a checked label warns of nothing");
  const unknown = await ask(harness, ["--question", "Unknown?", "--label", "Nope"]);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /not the name of an open Linear project/);
  linear.projects = null;
  await refresh();
  const kept = await ask(harness, ["--question", "Still known?", "--label", "Nope"]);
  assert.equal(kept.exitCode, 1, "a failed read keeps the last good list");
});

test("every ask ends with the Pause option, which is not recommended, and an answer to it reaches the asker", async () => {
  const { harness, sends } = await setup();
  const id = await askId(harness, ["--question", "Go?", "--option", "Yes.", "--label", "x"]);
  const [shown] = (await list(harness)).asks;
  assert.deepEqual(shown!.options.map((option) => [option.letter, option.recommended]), [["A", true], ["B", false]]);
  assert.match(shown!.options[1]!.text, /^Pause it: /);
  await harness.behavior.callRpc("asks.answer", { id, option: "B", text: "" });
  assert.match(sends.at(-1)!.input[0]!.text, /B: Pause it: stop this work for now/);
});

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-20T10:00:00Z");

async function clocked() {
  const clock = { at: T0 };
  const made = await setup({ now: () => clock.at });
  return { ...made, clock };
}

const expiryMessages = (sends: Array<{ input: Array<{ text: string }> }>) => sends.map((send) => send.input[0]!.text).filter((text) => text.startsWith("[sgc-steward] Expired"));

test("an unanswered ask expires after 3 days, and 1 day when urgent, and the asker is told once", async () => {
  const { harness, sends, refresh, clock } = await clocked();
  const normal = await askId(harness, ["--question", "Slow?"]);
  const urgent = await askId(harness, ["--question", "Fast?", "--urgent"]);
  clock.at = T0 + DAY - 1;
  await refresh();
  assert.equal((await list(harness)).asks.length, 2, "nothing expires before its boundary");
  clock.at = T0 + DAY;
  await refresh();
  assert.deepEqual((await list(harness)).asks.map((row) => row.id), [normal]);
  assert.equal(expiryMessages(sends).length, 1);
  assert.match(expiryMessages(sends)[0]!, new RegExp(`^\\[sgc-steward\\] Expired ${urgent}\\n`));
  await refresh();
  await refresh();
  assert.equal(expiryMessages(sends).length, 1, "later polls tell nobody again");
  clock.at = T0 + 3 * DAY;
  await refresh();
  assert.equal(expiryMessages(sends).length, 2);
  assert.deepEqual((await list(harness)).asks, []);
});

test("an expired ask refuses an answer with a clear error, and an ask on an issue gets its record once", async () => {
  const { harness, linear, refresh, clock } = await clocked();
  linear.addIssue("TEAM-12", []);
  const id = await askId(harness, ["--question", "Ship?", "--issue", "TEAM-12"]);
  clock.at = T0 + 3 * DAY;
  await refresh();
  await refresh();
  const refused = await rejection(harness.behavior.callRpc("asks.answer", { id, option: "A", text: "" }));
  assert.equal(refused.code, "conflict");
  assert.match(refused.message, /expired/);
  assert.equal(linear.calls.filter((call) => call.startsWith("createComment")).length, 1, "one record, not one per poll");
  assert.match(linear.find("TEAM-12")!.comments[0]!.body, /expired/);
});

test("bb sgc questions --json lists the asks that expired in the last 14 days", async () => {
  const { harness, refresh, clock } = await clocked();
  const id = await askId(harness, ["--question", "Ship?"]);
  clock.at = T0 + 3 * DAY;
  await refresh();
  const shown = JSON.parse((await harness.behavior.runCli(["questions", "--cached", "--json"])).stdout) as Panel & { expired: Array<{ id: string; expiredAt: number }> };
  assert.deepEqual(shown.expired.map((row) => [row.id, row.expiredAt]), [[id, T0 + 3 * DAY]]);
  clock.at = T0 + 3 * DAY + 15 * DAY;
  await refresh();
  const later = JSON.parse((await harness.behavior.runCli(["questions", "--cached", "--json"])).stdout) as { expired: unknown[] };
  assert.deepEqual(later.expired, [], "an expiry older than 14 days drops out");
});

test("an ask expires without a Linear key too", async () => {
  const clock = { at: T0 };
  const { harness, sends } = await setup({ key: null, now: () => clock.at });
  await askId(harness, ["--question", "Ship?"]);
  clock.at = T0 + 3 * DAY;
  await harness.behavior.callRpc("questions.refresh", null);
  assert.equal(expiryMessages(sends).length, 1);
});

test("the project list belongs to the team it was read for: after a team change, no list is known until the new one is read", async () => {
  const { harness, linear, refresh } = await setup();
  linear.projects = ["Old team project"];
  await refresh();
  assert.equal((await ask(harness, ["--question", "Old?", "--label", "old team project"])).exitCode, 0);
  await harness.behavior.setSettings({ teamKey: "NEW" });
  linear.projects = null;
  await refresh();
  const after = await ask(harness, ["--question", "New?", "--label", "Old team project", "--json"]);
  assert.equal(after.exitCode, 0, "old-team names are not checked against: no list is known, so it only warns");
  assert.match((JSON.parse(after.stdout) as { warnings: string[] }).warnings[0]!, /not checked/);
});

test("expiry does not record that it told an archived thread to pause", async () => {
  const { harness, linear, sends, refresh, clock } = await clocked();
  const issue = linear.addIssue("TEAM-12", []);
  await askId(harness, ["--question", "Ship?", "--issue", issue.identifier]);
  harness.inspection.sdk.stub("threads.get", async () => ({ archivedAt: new Date(T0).toISOString() }));

  clock.at = T0 + 3 * DAY;
  await refresh();
  assert.equal(expiryMessages(sends).length, 0);
  assert.equal(issue.comments.length, 1);
  assert.doesNotMatch(issue.comments[0]!.body, /thread was told to save its work and pause/);
});

test("the expiry record never says the asker was told, only that a notice was queued", async () => {
  const { harness, linear, refresh, clock } = await clocked();
  const issue = linear.addIssue("TEAM-12", []);
  await askId(harness, ["--question", "Ship?", "--issue", issue.identifier]);
  harness.inspection.sdk.stub("threads.send", async () => {
    throw new Error("send failed");
  });
  clock.at = T0 + 3 * DAY;
  await refresh();
  assert.doesNotMatch(issue.comments[0]!.body, /was told/);
  assert.match(issue.comments[0]!.body, /notice to save its work and pause was queued/);
  assert.equal(((await harness.behavior.callRpc("questions.list", null)) as Panel).undelivered.length, 1);
});
