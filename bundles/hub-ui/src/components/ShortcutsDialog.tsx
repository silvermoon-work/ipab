import { Keyboard } from "lucide-react";
import { Button, DialogModal } from "./ui/primitives.js";

const SHORTCUT_ROWS: ReadonlyArray<{ keys: string; description: string }> = [
  {
    keys: "1 – 4",
    description: "Switch Overview / Requests / Members / Authority",
  },
  { keys: "r", description: "Refresh snapshot immediately" },
  { keys: "p", description: "Pause or resume 5s auto-polling" },
  { keys: "/", description: "Focus search filter in current view" },
  { keys: "Esc", description: "Close dialog or clear active filter" },
  { keys: "?", description: "Toggle this keyboard shortcut guide" },
];

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <DialogModal
      open={open}
      onOpenChange={onOpenChange}
      title={
        <span className="inline-flex items-center gap-2">
          <Keyboard className="h-4 w-4 text-slate-500 dark:text-slate-400" />
          <span>Keyboard Shortcuts</span>
        </span>
      }
      description="Shortcuts are inactive while typing in inputs or when another dialog is open."
      footer={
        <Button
          variant="primary"
          onClick={() => {
            onOpenChange(false);
          }}
        >
          Done
        </Button>
      }
    >
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200/80 dark:divide-slate-800 dark:border-slate-800">
        {SHORTCUT_ROWS.map((row) => (
          <div
            key={row.keys}
            className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-xs"
          >
            <span className="text-slate-600 dark:text-slate-300">
              {row.description}
            </span>
            <kbd className="shrink-0 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 shadow-2xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
              {row.keys}
            </kbd>
          </div>
        ))}
      </div>
    </DialogModal>
  );
}
