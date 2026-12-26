import { useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import {
  SettingsBadge,
  SettingsList,
  SettingsListAction,
  SettingsListItem,
  SettingsListMessage,
} from "@/components/ui/settings-section";
import {
  MAX_STAGES,
  type AccountSpend,
  type ProviderRouting,
  type Stage,
} from "./contract.js";
import { EditableField, parseAmount } from "./editable-field.js";
import type { capsRpcContract } from "./rpc.js";
import { errorText, usageLabels } from "./spend-view.js";

function moved<T>(items: readonly T[], from: number, to: number): T[] {
  const rest = items.filter((_, index) => index !== from);
  return [...rest.slice(0, to), items[from]!, ...rest.slice(to)];
}

/** Up, down and remove for one entry of a list. */
function OrderButtons<T>({
  name,
  items,
  index,
  change,
}: {
  name: string;
  items: readonly T[];
  index: number;
  change: (items: T[]) => void;
}) {
  const buttons = [
    {
      icon: "ArrowUp",
      label: `Move ${name} up`,
      disabled: index === 0,
      run: () => change(moved(items, index, index - 1)),
    },
    {
      icon: "ArrowDown",
      label: `Move ${name} down`,
      disabled: index === items.length - 1,
      run: () => change(moved(items, index, index + 1)),
    },
    {
      icon: "X",
      label: `Remove ${name}`,
      disabled: false,
      run: () => change(items.filter((_, other) => other !== index)),
    },
  ];
  return (
    <div className="flex items-center">
      {buttons.map(({ icon, label, disabled, run }) => (
        <Button
          key={icon}
          type="button"
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground [&_[data-icon-root]]:size-3.5"
          aria-label={label}
          disabled={disabled}
          onClick={run}
        >
          <Icon name={icon} aria-hidden />
        </Button>
      ))}
    </div>
  );
}

function StageItem({
  stage,
  index,
  accounts,
  nextId,
  order,
  save,
  press,
}: {
  stage: Stage;
  index: number;
  accounts: readonly AccountSpend[];
  /** The account of this stage that takes the next new conversation. */
  nextId: string | null;
  order: React.ReactNode;
  /** Rejects when it fails, for the field to show. */
  save: (stage: Stage) => Promise<void>;
  press: (stage: Stage) => void;
}) {
  const { accountIds, untilPercent } = stage;
  const name = `stage ${index + 1}`;
  const setAccounts = (ids: string[]) => press({ ...stage, accountIds: ids });
  const others = accounts.filter(
    (item) => !accountIds.includes(item.accountId),
  );
  return (
    <SettingsListItem
      title={`Stage ${index + 1}`}
      control={
        <>
          <span className="text-xs text-subtle-foreground">until</span>
          <EditableField
            label={`Percentage of ${name}`}
            className="w-20"
            suffix="%"
            inputMode="decimal"
            placeholder="Full"
            saved={untilPercent === null ? "" : String(untilPercent)}
            save={async (text) => {
              const percent = parseAmount(text, 100);
              if (percent === null) throw new Error("Use 1 to 100.");
              await save({ ...stage, untilPercent: percent.value });
            }}
          />
          {order}
        </>
      }
    >
      {accountIds.map((id, position) => {
        const account = accounts.find((item) => item.accountId === id);
        const label = account?.label ?? "Removed account";
        return (
          <SettingsListItem
            key={id}
            title={label}
            badge={id === nextId ? "New conversations" : undefined}
            meta={account === undefined ? [] : usageLabels(account)}
            control={
              <OrderButtons
                name={`${label} in ${name}`}
                items={accountIds}
                index={position}
                change={setAccounts}
              />
            }
          />
        );
      })}
      {others.length === 0 ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              className="-ml-2 h-7 px-2 text-muted-foreground"
              aria-label={`Add an account to ${name}`}
            >
              <Icon name="Plus" aria-hidden />
              Add account
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {others.map((item) => (
              <DropdownMenuItem
                key={item.accountId}
                onSelect={() => setAccounts([...accountIds, item.accountId])}
              >
                {item.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </SettingsListItem>
  );
}

export function StagesEditor({
  routing,
  accounts,
  refresh,
}: {
  routing: ProviderRouting;
  accounts: readonly AccountSpend[];
  refresh: () => Promise<void>;
}) {
  const rpc = useRpc<typeof capsRpcContract>();
  // What the user sees at once, until the report has it.
  const [draft, setDraft] = useState<Stage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stages = draft ?? routing.stages;
  const save = async (next: Stage[] | null) => {
    setDraft(next);
    try {
      await rpc.call("caps.setStages", {
        provider: routing.provider,
        stages: next === null || next.length === 0 ? null : next,
      });
      await refresh();
      setError(null);
    } finally {
      setDraft((current) => (current === next ? null : current));
    }
  };
  const press = (next: Stage[] | null) =>
    void save(next).catch((saveError: unknown) =>
      setError(errorText(saveError)),
    );
  const replaced = (index: number, stage: Stage) =>
    stages.map((item, other) => (other === index ? stage : item));
  // A key that moves with the stage, so that a typed percentage does too.
  const seen = new Map<string, number>();
  const keys = stages.map(({ accountIds }) => {
    const ids = accountIds.join();
    const count = seen.get(ids) ?? 0;
    seen.set(ids, count + 1);
    return `${ids}#${count}`;
  });
  const listed = new Set(stages.flatMap(({ accountIds }) => accountIds));
  const unlisted = accounts.filter((item) => !listed.has(item.accountId));
  return (
    <SettingsList
      title="Stages"
      description="Stages replace the account selection above. New conversations and failovers go to the first account that is below the percentage of its stage, counted on the weekly cap without bumps and on the provider's limits. An empty percentage fills the account. When no stage has room, any account that can still serve is used."
    >
      {error === null ? null : (
        <SettingsListMessage tone="error">{error}</SettingsListMessage>
      )}
      {stages.length === 0 ? (
        <SettingsListMessage>
          No account has a cap, so the account selection of the pool applies.
          Set a cap or add a stage.
        </SettingsListMessage>
      ) : null}
      {stages.map((stage, index) => (
        <StageItem
          key={keys[index]}
          stage={stage}
          index={index}
          accounts={accounts}
          nextId={
            draft === null && routing.next?.stage === index
              ? routing.next.accountId
              : null
          }
          order={
            <OrderButtons
              name={`stage ${index + 1}`}
              items={stages}
              index={index}
              change={press}
            />
          }
          save={(changed) => save(replaced(index, changed))}
          press={(changed) => press(replaced(index, changed))}
        />
      ))}
      {stages.length === 0 || unlisted.length === 0 ? null : (
        <SettingsListMessage>
          In no stage, so used last:{" "}
          {unlisted.map(({ label }) => label).join(", ")}
        </SettingsListMessage>
      )}
      <div className="flex flex-wrap items-center gap-x-6 pt-1">
        <SettingsListAction
          disabled={stages.length >= MAX_STAGES}
          onClick={() =>
            press([...stages, { accountIds: [], untilPercent: null }])
          }
        >
          Add stage
        </SettingsListAction>
        {routing.custom ? (
          <SettingsListAction icon="RotateCcw" onClick={() => press(null)}>
            Use the default stages
          </SettingsListAction>
        ) : stages.length === 0 ? null : (
          <SettingsBadge>Default stages</SettingsBadge>
        )}
      </div>
    </SettingsList>
  );
}
