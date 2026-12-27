import { useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  SettingsBadge,
  SettingsList,
  SettingsListItem,
} from "@/components/ui/settings-section";
import type { AccountSpend, SpendReport } from "./contract.js";
import { EditableField, parseAmount } from "./editable-field.js";
import type { capsRpcContract } from "./rpc.js";
import {
  CapBar,
  errorText,
  formatTime,
  formatUsd,
  limitLabels,
  spendCaveat,
  spendLabel,
} from "./spend-view.js";

function BumpForm({
  account,
  close,
  refresh,
}: {
  account: AccountSpend;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const rpc = useRpc<typeof capsRpcContract>();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usd = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(usd) && usd !== 0;
  return (
    <form
      className="space-y-1 py-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || saving) return;
        setSaving(true);
        rpc
          .call("caps.bump", {
            accountId: account.accountId,
            usd,
            note: note.trim() || null,
          })
          .then(refresh)
          .then(close, (saveError: unknown) => {
            setError(errorText(saveError));
            setSaving(false);
          });
      }}
    >
      <fieldset
        disabled={saving}
        className="flex min-w-0 flex-wrap items-center gap-2"
      >
        <Input
          autoFocus
          className="h-8 w-28"
          inputMode="decimal"
          placeholder="Amount in $"
          aria-label={`Bump for ${account.label} in US dollars`}
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <Input
          className="h-8 min-w-32 flex-1"
          maxLength={200}
          placeholder="Note (optional)"
          aria-label={`Note for the bump of ${account.label}`}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={!valid}>
          Add bump
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={close}>
          Cancel
        </Button>
      </fieldset>
      {error === null ? (
        <p className="text-xs text-subtle-foreground/75">
          Raises the cap until this week ends. A negative amount takes back an
          earlier bump.
        </p>
      ) : (
        <p role="alert" className="text-xs text-destructive-text">
          {error}
        </p>
      )}
    </form>
  );
}

function AccountItem({
  account,
  report,
  refresh,
}: {
  account: AccountSpend;
  report: SpendReport;
  refresh: () => Promise<void>;
}) {
  const rpc = useRpc<typeof capsRpcContract>();
  const [bumping, setBumping] = useState(false);
  const { weeklyCapUsd: cap, effectiveCapUsd: effective, bumps } = account;
  const caveat = spendCaveat(account);
  const limits = limitLabels(account);
  return (
    <SettingsListItem
      title={account.label}
      badge={
        account.cappedUntil !== null ? (
          <SettingsBadge>Cap reached</SettingsBadge>
        ) : !account.enabled ? (
          <SettingsBadge>Disabled</SettingsBadge>
        ) : undefined
      }
      meta={[`${spendLabel(account)} this week`]}
      description={
        <div className="space-y-1.5">
          {cap === null || effective === null || bumps.length === 0 ? null : (
            <p>
              Cap {formatUsd(cap)} + bumps {formatUsd(account.bumpUsd)} ={" "}
              {formatUsd(effective)} until{" "}
              {formatTime(report.weekEndsAt, report)}
            </p>
          )}
          {limits.length === 0 ? null : (
            <p>Provider limits used: {limits.join(" · ")}</p>
          )}
          {caveat === null ? null : <p>{caveat}</p>}
          <CapBar account={account} className="max-w-md" />
        </div>
      }
      control={
        <>
          <EditableField
            label={`Weekly cap for ${account.label} in US dollars`}
            className="w-28"
            prefix="$"
            inputMode="decimal"
            placeholder="No cap"
            saved={cap === null ? "" : String(cap)}
            save={async (text) => {
              const amount = parseAmount(text);
              if (amount === null)
                throw new Error("Use an amount above 0, or leave it empty.");
              await rpc.call("caps.setAccount", {
                accountId: account.accountId,
                weeklyCapUsd: amount.value,
              });
              await refresh();
            }}
          />
          <Button
            size="sm"
            variant="outline"
            aria-label={`Bump the cap of ${account.label}`}
            aria-expanded={bumping}
            disabled={cap === null}
            onClick={() => setBumping(!bumping)}
          >
            Bump
          </Button>
        </>
      }
    >
      {bumps.length === 0 && !bumping ? undefined : (
        <>
          {bumps.map((bump, index) => (
            <SettingsListItem
              key={index}
              title={`${bump.usd > 0 ? "+" : ""}${formatUsd(bump.usd)}`}
              meta={[formatTime(bump.at, report), bump.note]}
            />
          ))}
          {bumping ? (
            <BumpForm
              account={account}
              close={() => setBumping(false)}
              refresh={refresh}
            />
          ) : null}
        </>
      )}
    </SettingsListItem>
  );
}

export function AccountCaps({
  accounts,
  report,
  refresh,
}: {
  accounts: readonly AccountSpend[];
  report: SpendReport;
  refresh: () => Promise<void>;
}) {
  return (
    <SettingsList
      title="Weekly caps"
      description="An account at its cap takes no new conversations until the next week. Spend is estimated: recorded tokens at API list prices."
    >
      {accounts.map((account) => (
        <AccountItem
          key={account.accountId}
          account={account}
          report={report}
          refresh={refresh}
        />
      ))}
    </SettingsList>
  );
}
