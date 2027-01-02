/** A small button that opens a list to choose from, and the workspace's icons. */
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

const PATHS = {
  plus: "M12 5v14M5 12h14",
  up: "M12 19V5M6 11l6-6 6 6",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  sidebar: "M4 5h16v14H4zM9 5v14",
  folder: "M3 6h6l2 2h10v11H3z",
  branch:
    "M6 7v10M18 10c0 4-6 3-11 7M6 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4M6 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4M18 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
  agent: "M5 9h14v10H5zM12 9V4M9 13v2M15 13v2",
  terminal: "M5 7l5 5-5 5M12 17h7",
  check: "M5 12l5 5 9-10",
  supervised: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
  auto_accept_edits: "M12 20h9M16.5 3.5l3 3L7 19l-4 1 1-4z",
  auto: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4",
  full_access: "M12 3l8 3v6c0 5-3.500 8-8 9-4.500-1-8-4-8-9V6zM4 3l16 18",
} as const;
export type IconName = keyof typeof PATHS;
export const Icon = ({ name }: { name: IconName }) => (
  <svg className="ws-icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);

export type MenuItem = {
  id: string;
  label: string;
  note?: string;
  icon?: IconName;
  /** Why it can't be used now. */
  locked?: string | undefined;
};

export function Menu({
  label,
  items,
  value,
  onPick,
  children,
  align = "start",
  side = "down",
  disabled = false,
}: {
  /** What the button is for. Its text is the choice, which alone doesn't say. */
  label: string;
  items: readonly MenuItem[];
  /** The chosen one. Without it these are actions, not a choice. */
  value?: string;
  onPick: (id: string) => void;
  children: ReactNode;
  align?: "start" | "end";
  side?: "down" | "up";
  disabled?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const buttons = () => [...(root.current?.querySelectorAll<HTMLElement>("[data-item]") ?? [])];
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) root.current?.querySelector("button")?.focus();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: only opening moves the focus
  useEffect(() => {
    if (!open) return;
    const all = buttons();
    (all.find((b) => b.getAttribute("aria-checked") === "true") ?? all[0])?.focus();
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are for the buttons inside it
    <div
      className="ws-menu"
      ref={root}
      onKeyDown={(e) => {
        if (!open) return;
        const all = buttons();
        const at = all.indexOf(document.activeElement as HTMLElement);
        const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
        if (to !== undefined) {
          e.preventDefault();
          all.at(to % all.length)?.focus();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close(true);
        } else if (e.key === "Tab") setOpen(false);
      }}
    >
      <button
        type="button"
        className="ws-pill-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={
          value === undefined
            ? label
            : `${label}: ${items.find((i) => i.id === value)?.label ?? value}`
        }
        title={label}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {children}
      </button>
      {open && (
        <div
          className="ws-menu__list"
          id={id}
          role="menu"
          aria-label={label}
          data-align={align}
          data-side={side}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              data-item=""
              role={value === undefined ? "menuitem" : "menuitemradio"}
              {...(value === undefined ? {} : { "aria-checked": item.id === value })}
              aria-disabled={item.locked !== undefined || undefined}
              onClick={() => {
                if (item.locked !== undefined) return;
                close(true);
                onPick(item.id);
              }}
            >
              {item.icon && <Icon name={item.icon} />}
              <span>
                <b>{item.label}</b>
                {(item.locked ?? item.note) && <small>{item.locked ?? item.note}</small>}
              </span>
              {item.id === value && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
