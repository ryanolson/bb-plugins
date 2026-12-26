import { useRef, useState, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { errorText } from "./spend-view.js";

/** Reads an amount. Empty means none; null stands for a text to refuse. */
export function parseAmount(
  text: string,
  max = Number.POSITIVE_INFINITY,
): { value: number | null } | null {
  if (text === "") return { value: null };
  const value = Number(text);
  return Number.isFinite(value) && value > 0 && value <= max ? { value } : null;
}

/** An input that saves on blur or Enter, and keeps a text it cannot save. */
export function EditableField({
  label,
  saved,
  save,
  prefix,
  suffix,
  className,
  ...input
}: {
  label: string;
  saved: string;
  /** Rejects with the message to show. */
  save: (text: string) => Promise<void>;
  prefix?: string;
  suffix?: string;
  className?: string;
} & Pick<ComponentProps<"input">, "inputMode" | "placeholder" | "list">) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The text that is on its way, which `saved` does not show yet.
  const saving = useRef<string | null>(null);
  const text = draft ?? saved;
  const unit = text === "" ? undefined : (prefix ?? suffix);
  const commit = async () => {
    if (draft === null || draft.trim() === (saving.current ?? saved)) {
      setDraft(null);
      setError(null);
      return;
    }
    const submitted = draft.trim();
    saving.current = submitted;
    try {
      await save(submitted);
      // Keep what was typed while this text was being saved.
      setDraft((current) => (current === draft ? null : current));
      setError(null);
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      if (saving.current === submitted) saving.current = null;
    }
  };
  return (
    <div className={cn("shrink-0", className)}>
      <div className="relative">
        <Input
          {...input}
          aria-label={label}
          aria-invalid={error === null ? undefined : true}
          className={cn(
            "h-8",
            prefix !== undefined && unit !== undefined && "pl-7",
            suffix !== undefined && "text-right",
            suffix !== undefined && unit !== undefined && "pr-7",
          )}
          value={text}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {unit === undefined ? null : (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-y-0 flex items-center text-sm text-muted-foreground",
              prefix === undefined ? "right-3" : "left-3",
            )}
          >
            {unit}
          </span>
        )}
      </div>
      {error === null ? null : (
        <p role="alert" className="mt-1 text-xs text-destructive-text">
          {error}
        </p>
      )}
    </div>
  );
}
