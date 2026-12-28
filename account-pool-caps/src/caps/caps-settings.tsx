import { useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import {
  SettingsListMessage,
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import { ChoiceDropdownSetting } from "@/components/ui/settings-choice-dropdown";
import { AccountCaps } from "./account-caps.js";
import type {
  CapsPolicy,
  CapsPolicyInput,
  ProviderRouting,
  SpendReport,
} from "./contract.js";
import { EditableField } from "./editable-field.js";
import type { capsRpcContract } from "./rpc.js";
import { errorText, formatTime, useSpendReport } from "./spend-view.js";
import { StagesEditor } from "./stages-editor.js";
import { isTimeZone, WEEKDAYS } from "./week.js";

const PROVIDER_NAMES = { claude: "Claude", codex: "Codex" } as const;

const PINNED_CHOICES = [
  {
    key: "finish",
    title: "Finish there",
    description: "They stay on the account until they are idle for 65 minutes.",
  },
  {
    key: "move",
    title: "Move at once",
    description: "Their next request goes to another account.",
  },
] as const satisfies readonly {
  key: CapsPolicy["pinnedConversations"];
  title: string;
  description: string;
}[];

const WEEKDAY_CHOICES = WEEKDAYS.map((day) => {
  const title = `${day.slice(0, 1).toUpperCase()}${day.slice(1)}`;
  return { key: day, title, description: `From ${title} at 00:00.` };
});

function nextPlace(routing: ProviderRouting, report: SpendReport): string {
  const { next, stages } = routing;
  if (stages.length === 0)
    return "New conversations follow the account selection of the pool.";
  if (next === null) return "No account can take a new conversation now.";
  const label = report.accounts.find(
    ({ accountId }) => accountId === next.accountId,
  )?.label;
  return `New conversations go to ${label}: ${next.stage === null ? "no stage has room" : `stage ${next.stage + 1}`}.`;
}

function WeekSettings({
  report,
  refresh,
}: {
  report: SpendReport;
  refresh: () => Promise<void>;
}) {
  const rpc = useRpc<typeof capsRpcContract>();
  const [error, setError] = useState<string | null>(null);
  const timeZones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  const { policy } = report;
  const save = async (input: CapsPolicyInput) => {
    await rpc.call("caps.setPolicy", input);
    await refresh();
  };
  const choose = (input: CapsPolicyInput) =>
    void save(input).then(
      () => setError(null),
      (saveError: unknown) => setError(errorText(saveError)),
    );
  return (
    <SettingsSection
      title="Weekly cap rules"
      description={`For the accounts with a cap, of both providers. The caps reset ${formatTime(report.weekEndsAt, report)}.`}
    >
      <div className="divide-y divide-border [&>*]:py-3 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
        {error === null ? null : (
          <SettingsListMessage tone="error">{error}</SettingsListMessage>
        )}
        <ChoiceDropdownSetting
          label="Week starts on"
          description="Caps and bumps start again at 00:00 on this day. Provider limits keep their own reset times."
          triggerAriaLabel="Week starts on"
          options={WEEKDAY_CHOICES}
          selected={
            WEEKDAY_CHOICES.find(({ key }) => key === policy.weekStartsOn) ??
            WEEKDAY_CHOICES[0]!
          }
          onSelect={(key) => {
            const day = WEEKDAYS.find((item) => item === key);
            if (day !== undefined) choose({ weekStartsOn: day });
          }}
        />
        <SettingsWithControl
          label="Time zone"
          description="Recorded days keep their dates, so a change near the start of a week can move a few hours of spend into the other week."
        >
          <EditableField
            label="Time zone of the week"
            className="w-56"
            list="weekly-caps-time-zones"
            saved={policy.timeZone}
            save={async (timeZone) => {
              if (!isTimeZone(timeZone))
                throw new Error("Use a name such as America/Los_Angeles.");
              await save({ timeZone });
            }}
          />
          <datalist id="weekly-caps-time-zones">
            {timeZones.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </SettingsWithControl>
        <ChoiceDropdownSetting
          label="Running conversations on a capped account"
          description="A move loses the prompt cache, and can lose earlier thinking."
          triggerAriaLabel="Running conversations on a capped account"
          options={PINNED_CHOICES}
          selected={
            PINNED_CHOICES.find(
              ({ key }) => key === policy.pinnedConversations,
            ) ?? PINNED_CHOICES[0]
          }
          onSelect={(key) => {
            const choice = PINNED_CHOICES.find((item) => item.key === key);
            if (choice !== undefined)
              choose({ pinnedConversations: choice.key });
          }}
        />
      </div>
    </SettingsSection>
  );
}

export function WeeklyCapsSettings() {
  const { report, error, refresh } = useSpendReport();
  if (report === null)
    return (
      <SettingsSection title="Caps and stages">
        <SettingsListMessage tone={error === null ? "muted" : "error"}>
          {error ?? "Loading…"}
        </SettingsListMessage>
      </SettingsSection>
    );
  return (
    <div className="space-y-6">
      {error === null ? null : (
        <SettingsListMessage tone="error">{error}</SettingsListMessage>
      )}
      {report.routing.length === 0 ? (
        <SettingsSection title="Caps and stages">
          <SettingsListMessage>Add an account to cap it.</SettingsListMessage>
        </SettingsSection>
      ) : null}
      {report.routing.map((routing) => {
        const accounts = report.accounts.filter(
          ({ provider }) => provider === routing.provider,
        );
        return (
          <SettingsSection
            key={routing.provider}
            title={`${PROVIDER_NAMES[routing.provider]} caps and stages`}
            description={nextPlace(routing, report)}
            bodyClassName="space-y-4 rounded-none border-0 bg-transparent p-0"
          >
            <AccountCaps
              accounts={accounts}
              report={report}
              refresh={refresh}
            />
            <StagesEditor
              routing={routing}
              accounts={accounts}
              refresh={refresh}
            />
          </SettingsSection>
        );
      })}
      <WeekSettings report={report} refresh={refresh} />
    </div>
  );
}
