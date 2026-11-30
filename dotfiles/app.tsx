import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { Machine, rpcContract } from "./contract.ts";
import { CHANNEL, statusLabel } from "./status-view.ts";

const button = "rounded-md border border-input px-3 py-1.5 font-medium hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";

function DotfilesSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, setRows] = useState<Machine[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const sequence = useRef(0);

  const load = useCallback(async (method: "refresh" | "snapshot" | "poll") => {
    const request = ++sequence.current;
    if (method === "refresh") setRefreshing(true);
    try {
      const result = await rpc.call(method, null);
      if (request === sequence.current) {
        setRows(result);
        setLoadError(null);
      }
    } catch (error) {
      if (request === sequence.current) setLoadError(error instanceof Error ? error.message : "Could not load dotfiles status.");
    } finally {
      if (method === "refresh") setRefreshing(false);
    }
  }, [rpc]);

  useEffect(() => { void load("refresh"); }, [load]);
  useRealtime(CHANNEL, () => { if (!refreshing) void load("snapshot"); });
  const updating = rows?.some((row) => row.running !== null && row.status !== "blocked");
  useEffect(() => {
    if (!updating || refreshing) return;
    let polling = false;
    const timer = setInterval(async () => {
      if (polling) return;
      polling = true;
      await load("poll");
      polling = false;
    }, 4_000);
    return () => clearInterval(timer);
  }, [load, updating, refreshing]);

  async function update(row: Machine) {
    if (!row.action) return;
    setPending(row.hostId);
    setUpdateError(null);
    try {
      await rpc.call("update", { hostId: row.hostId, target: row.action.target });
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : `Could not update ${row.name}.`);
    } finally {
      await load("poll");
      setPending(null);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <button className={button} type="button" disabled={refreshing} onClick={() => void load("refresh")}>
        {refreshing ? "Checking…" : "Check now"}
      </button>
      {loadError && <p role="alert" className="text-destructive">{loadError}</p>}
      {updateError && <p role="alert" className="text-destructive">{updateError}</p>}
      {rows?.length === 0 && <p className="text-muted-foreground">No machines enrolled.</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full table-auto text-left">
            <thead className="text-muted-foreground">
              <tr className="border-b border-border">
                <th scope="col" className="px-3 py-2 font-medium">Machine</th>
                <th scope="col" className="px-3 py-2 font-medium">Status</th>
                <th scope="col" className="px-3 py-2 font-medium">Last update</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.hostId} className="align-top border-b border-border last:border-b-0">
                  <th scope="row" className="px-3 py-3 font-medium">{row.name}</th>
                  <td className="space-y-2 px-3 py-3">
                    <div>{statusLabel(row)}</div>
                    <div className="text-xs text-muted-foreground">
                      {row.targets ? (
                        <>Targets checked <time dateTime={new Date(row.targets.checkedAt).toISOString()}>
                          {new Date(row.targets.checkedAt).toLocaleString()}
                        </time></>
                      ) : "Targets unchecked"}
                    </div>
                    {!!row.targets?.editedPaths.length && (
                      <ul className="list-disc space-y-0.5 pl-4 text-xs">
                        {row.targets.editedPaths.map((path, index) => <li key={index} className="break-all">{path}</li>)}
                        {row.targets.editedTargets > row.targets.editedPaths.length && <li>Additional edited paths omitted</li>}
                      </ul>
                    )}
                    {row.action && (
                      <button className={button} type="button" disabled={pending !== null} aria-label={`Update ${row.name}`} onClick={() => void update(row)}>
                        {pending === row.hostId ? "Starting…" : row.action.label}
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {row.lastUpdate ? (
                      <div className="space-y-1">
                        <div>{row.lastUpdate.outcome === "noop" ? "Already current"
                          : row.lastUpdate.outcome === "passed" ? "Passed" : `Failed (exit ${row.lastUpdate.exitCode})`}</div>
                        <time className="block text-xs text-muted-foreground" dateTime={new Date(row.lastUpdate.finishedAt).toISOString()}>
                          {new Date(row.lastUpdate.finishedAt).toLocaleString()}
                        </time>
                        {row.lastUpdate.outcome === "failed" && <p className="text-xs text-muted-foreground">{row.lastUpdate.tail.at(-1)}</p>}
                      </div>
                    ) : <span className="text-muted-foreground">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "machines", title: "Machine dotfiles", component: DotfilesSettings });
});
