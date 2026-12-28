import { useCallback, useEffect, useRef, useState } from "react";
import {
  useComposer,
  useRealtime,
  useRpc,
  type ComposerDraft,
  type ComposerDraftReplacement,
  type ComposerMention,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { ACCOUNT_POOL_ACCOUNTS_CHANGED } from "../realtime.js";
import {
  CAPS_CHANGED,
  PICK_MENTION_PROVIDER,
  PICKS_CHANGED,
  poolProviderOf,
  type PickOptions,
} from "./contract.js";
import type { picksRpcContract } from "./rpc.js";
import { errorText } from "./spend-view.js";

type PickAccount = PickOptions["accounts"][number];

function stateOf(account: PickAccount): string | null {
  if (account.cappedUntil !== null) return "Weekly cap reached";
  if (account.status === "error") return "Sign-in problem";
  if (account.status === "exhausted") return "Limit reached";
  return account.status === "held" ? "Rate limited" : null;
}

type PickMention = Extract<ComposerMention, { kind: "plugin" }>;

function isPick(mention: ComposerMention): mention is PickMention {
  return (
    mention.kind === "plugin" &&
    mention.pluginId === "account-pool-caps" &&
    mention.provider === PICK_MENTION_PROVIDER
  );
}

/** The draft without its picks, each cut with one space next to it. */
export function withoutPicks({
  text,
  mentions,
}: ComposerDraft): ComposerDraftReplacement {
  const cuts = mentions.filter(isPick).map(({ from, to }) => {
    if (text[to] === " ") return { from, to: to + 1 };
    return text[from - 1] === " " ? { from: from - 1, to } : { from, to };
  });
  const moved = (offset: number) =>
    cuts.reduce(
      (total, cut) => (cut.to <= offset ? total - (cut.to - cut.from) : total),
      offset,
    );
  return {
    text: cuts.reduceRight(
      (rest, cut) => rest.slice(0, cut.from) + rest.slice(cut.to),
      text,
    ),
    mentions: mentions
      .filter((mention) => !isPick(mention))
      .map((mention) => ({
        ...mention,
        from: moved(mention.from),
        to: moved(mention.to),
      })),
  };
}

/**
 * A slash command works only at the start of a message. When a complete one
 * follows the pick, this is the draft with the pick last. Otherwise null: bb
 * puts the cursor at the end after such an edit, so half a command would get
 * the pick in its middle.
 */
export function commandFirst(
  draft: ComposerDraft,
): ComposerDraftReplacement | null {
  const [first] = draft.mentions;
  if (
    first === undefined ||
    !isPick(first) ||
    first.from !== 0 ||
    !/^\s*\/\S+\s/u.test(draft.text.slice(first.to))
  )
    return null;
  const { text, mentions } = withoutPicks(draft);
  const from = text.trimEnd().length + 1;
  const pill = draft.text.slice(first.from, first.to);
  return {
    text: `${text.trimEnd()} ${pill} `,
    mentions: [...mentions, { ...first, from, to: from + pill.length }],
  };
}

/** The accounts this composer can use, asked again when they change. */
function useOptions(threadId: string | null, providerId: string | null) {
  const rpc = useRpc<typeof picksRpcContract>();
  const [options, setOptions] = useState<PickOptions | null>(null);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++latest.current;
    const next = await rpc
      .call("picks.options", { threadId, providerId })
      .catch(() => null);
    if (request === latest.current) setOptions(next);
  }, [rpc, threadId, providerId]);
  useEffect(() => {
    void reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);
  useRealtime(PICKS_CHANGED, () => void reload());
  useRealtime(CAPS_CHANGED, () => void reload());
  useRealtime(ACCOUNT_POOL_ACCOUNTS_CHANGED, () => void reload());
  return { rpc, options, reload };
}

export function AccountPicker() {
  const composer = useComposer();
  const threadId =
    composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const providerId = composer.selection?.providerId ?? null;
  const { rpc, options, reload } = useOptions(threadId, providerId);
  const [moveTo, setMoveTo] = useState<PickAccount | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { draft } = composer;
  useEffect(() => {
    const reordered = threadId === null ? commandFirst(draft) : null;
    if (reordered !== null) composer.replace(reordered);
  }, [composer, draft, threadId]);

  // Another provider in the picker of a thread starts a new thread on Auto.
  if (options === null || options.provider !== poolProviderOf(providerId))
    return null;
  const pills = draft.mentions.filter(isPick);
  const [pill] = pills;
  const picked =
    threadId !== null
      ? options.picked
      : pill === undefined
        ? null
        : { accountId: pill.id, label: pill.label };
  if (picked === null && options.accounts.length < 2) return null;

  const save = async (accountId: string | null) => {
    if (threadId === null) return;
    setSaving(true);
    try {
      await rpc.call("picks.set", { threadId, accountId });
      await reload();
      setError(null);
      setMoveTo(null);
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setSaving(false);
    }
  };
  const choose = (account: PickAccount | null) => {
    if ((account?.accountId ?? null) === (picked?.accountId ?? null)) return;
    if (threadId !== null) {
      setError(null);
      if (account === null) void save(null);
      else setMoveTo(account);
      return;
    }
    if (pills.length > 0) composer.replace(withoutPicks);
    if (account !== null) {
      const pick = {
        provider: PICK_MENTION_PROVIDER,
        id: account.accountId,
        label: account.label,
      };
      composer.insert(draft.text.trim() === "" ? [pick, " "] : [" ", pick], {
        at: "end",
      });
    }
    composer.focus();
  };

  const name = picked?.label ?? "Auto";
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 max-w-40 gap-1 px-2 text-xs text-muted-foreground"
            aria-label={`Account: ${name}`}
            disabled={composer.isRunning || saving}
          >
            <Icon name="Layers" className="size-3.5" />
            <span className="truncate">{name}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuItem onSelect={() => choose(null)}>
            <PickRow
              label="Auto"
              note="Follow the stages"
              selected={picked === null}
            />
          </DropdownMenuItem>
          {options.accounts.map((account) => (
            <DropdownMenuItem
              key={account.accountId}
              onSelect={() => choose(account)}
            >
              <PickRow
                label={account.label}
                note={stateOf(account)}
                selected={picked?.accountId === account.accountId}
              />
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {error === null || moveTo !== null ? null : (
        <span role="alert" className="text-xs text-destructive-text">
          {error}
        </span>
      )}
      <Dialog
        open={moveTo !== null}
        onOpenChange={(open) => {
          if (!open) setMoveTo(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Move this thread to {moveTo?.label}?</DialogTitle>
            <DialogDescription>
              Your next message goes to {moveTo?.label}. If that account belongs
              to another organization, the model can lose its earlier reasoning,
              or the provider can refuse the conversation. You can change the
              account back.
            </DialogDescription>
          </DialogHeader>
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive-text">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setMoveTo(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={saving}
              onClick={() => void save(moveTo?.accountId ?? null)}
            >
              Move
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function PickRow({
  label,
  note,
  selected,
}: {
  label: string;
  note: string | null;
  selected: boolean;
}) {
  return (
    <span className="flex w-full items-center gap-2">
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {note === null ? null : (
        <span className="shrink-0 text-xs text-muted-foreground">{note}</span>
      )}
      <Icon
        name="Check"
        className={selected ? "size-4 shrink-0" : "invisible size-4 shrink-0"}
      />
    </span>
  );
}
