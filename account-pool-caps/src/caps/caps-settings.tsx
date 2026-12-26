import { useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Input } from "@/components/ui/input";
import {
  SettingsListMessage,
  SettingsRow,
  SettingsRowList,
  SettingsSection,
} from "@/components/ui/settings-section";
import { ChoiceDropdownSetting } from "@/components/ui/settings-choice-dropdown";
import type { AccountSpend, CapsPolicy } from "./contract.js";
import type { capsRpcContract } from "./rpc.js";
import {
  CapBar,
  errorText,
  formatWeekEnd,
  spendCaveat,
  spendLabel,
  useSpendReport,
} from "./spend-view.js";

const PINNED_CHOICES = [
  {
    key: "move",
    title: "Move at once",
    description: "Send the next request of every conversation elsewhere.",
  },
  {
    key: "finish",
    title: "Finish there",
    description:
      "Keep conversations that already use the account until they are idle.",
  },
] as const satisfies readonly {
  key: CapsPolicy["pinnedConversations"];
  title: string;
  description: string;
}[];

function CapInput({
  account,
  save,
}: {
  account: AccountSpend;
  save: (usd: number | null) => Promise<void>;
}) {
  const saved =
    account.weeklyCapUsd === null ? "" : String(account.weeklyCapUsd);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const commit = async () => {
    if (draft === null || draft.trim() === saved) {
      setDraft(null);
      setError(null);
      return;
    }
    const usd = draft.trim() === "" ? null : Number(draft);
    if (usd !== null && !(Number.isFinite(usd) && usd > 0)) {
      setError("Enter an amount above 0, or leave it empty for no cap.");
      return;
    }
    try {
      await save(usd);
      // Keep what was typed while this amount was being saved.
      setDraft((current) => (current === draft ? null : current));
      setError(null);
    } catch (saveError) {
      setError(errorText(saveError));
    }
  };
  return (
    <div className="w-32 shrink-0">
      <Input
        aria-label={`Weekly cap for ${account.label} in US dollars`}
        aria-invalid={error !== null}
        inputMode="decimal"
        placeholder="No cap"
        value={draft ?? saved}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {error === null ? null : (
        <p role="alert" className="mt-1 text-xs text-destructive-text">
          {error}
        </p>
      )}
    </div>
  );
}

export function WeeklyCapsSettings() {
  const rpc = useRpc<typeof capsRpcContract>();
  const { report, error } = useSpendReport();
  const [policyError, setPolicyError] = useState<string | null>(null);
  const message = policyError ?? error;
  return (
    <SettingsSection
      title="Weekly caps"
      description="An account at its cap takes no requests until the next week. Spend is estimated: recorded tokens at API list prices."
    >
      {message === null ? null : (
        <SettingsListMessage tone="error">{message}</SettingsListMessage>
      )}
      {report === null ? (
        error === null ? (
          <SettingsListMessage>Loading…</SettingsListMessage>
        ) : null
      ) : (
        <SettingsRowList>
          {report.accounts.length === 0 ? (
            <SettingsListMessage>Add an account to cap it.</SettingsListMessage>
          ) : null}
          {report.accounts.map((account) => (
            <SettingsRow key={account.accountId}>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="truncate">{account.label}</p>
                <p className="text-xs text-subtle-foreground">
                  {spendLabel(account)} this week
                  {account.cappedUntil === null ? "" : " · cap reached"}
                </p>
                <CapBar account={account} />
                {spendCaveat(account) === null ? null : (
                  <p className="text-xs text-subtle-foreground">
                    {spendCaveat(account)}
                  </p>
                )}
              </div>
              <CapInput
                account={account}
                save={async (weeklyCapUsd) => {
                  await rpc.call("caps.setAccount", {
                    accountId: account.accountId,
                    weeklyCapUsd,
                  });
                }}
              />
            </SettingsRow>
          ))}
          <div className="py-2.5 last:pb-0">
            <ChoiceDropdownSetting
              label="Conversations on a capped account"
              description={`The week ends ${formatWeekEnd(report)}. Change its first day or time zone with bb pool caps config.`}
              triggerAriaLabel="Conversations on a capped account"
              options={PINNED_CHOICES}
              selected={
                PINNED_CHOICES.find(
                  ({ key }) => key === report.policy.pinnedConversations,
                ) ?? PINNED_CHOICES[0]
              }
              onSelect={(key) => {
                const choice = PINNED_CHOICES.find((item) => item.key === key);
                if (choice === undefined) return;
                rpc
                  .call("caps.setPolicy", { pinnedConversations: choice.key })
                  .then(
                    () => setPolicyError(null),
                    (saveError: unknown) =>
                      setPolicyError(errorText(saveError)),
                  );
              }}
            />
          </div>
        </SettingsRowList>
      )}
    </SettingsSection>
  );
}
