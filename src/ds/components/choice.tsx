import { useState, type ReactNode } from "react";
import { Popover, Switch, Slider as RSlider, Checkbox as RCheckbox } from "radix-ui";
import { Command } from "cmdk";
import { Check, ChevronsUpDown, Minus } from "lucide-react";

export interface Option<T extends string = string> {
  value: T;
  label: ReactNode;
  /** Text used for search when `label` is not a string. */
  text?: string;
  hint?: ReactNode;
  icon?: ReactNode;
}

/** Searchable single-select (combobox). Keyboard: type to filter, ↑/↓, Enter. */
export function Select<T extends string>({
  value,
  onChange,
  options,
  placeholder = "Select…",
  size = "md",
  searchPlaceholder = "Search…",
  width,
  ariaLabel,
  searchable,
  variant,
  footer,
}: {
  value: T | undefined;
  onChange: (v: T) => void;
  options: Option<T>[];
  placeholder?: string;
  size?: "sm" | "md";
  searchPlaceholder?: string;
  width?: number | string;
  ariaLabel?: string;
  searchable?: boolean;
  /** "ghost": no border or fill, for selects that sit inside another bordered control. */
  variant?: "ghost";
  /** Extra actions under the list (e.g. "Manage…"); clicking one closes the popover. */
  footer?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);
  const showSearch = searchable ?? options.length > 7;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button className="dk-select-trigger" data-size={size} data-variant={variant} style={{ width }} role="combobox" aria-expanded={open} aria-label={ariaLabel}>
          <span className="row" style={{ gap: 6 }}>
            {current?.icon}
            {current ? current.label : <span className="muted">{placeholder}</span>}
          </span>
          <ChevronsUpDown size={13} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="dk-popover dk-combobox" align="start" sideOffset={4} style={{ minWidth: "var(--radix-popover-trigger-width)" }}>
          <Command loop>
            {showSearch && <Command.Input placeholder={searchPlaceholder} autoFocus />}
            <Command.List>
              <Command.Empty>No match</Command.Empty>
              {options.map((o) => (
                <Command.Item
                  key={o.value}
                  value={o.value + " " + (o.text ?? (typeof o.label === "string" ? o.label : ""))}
                  onSelect={() => {
                    onChange(o.value);
                    setOpen(false);
                  }}
                >
                  {o.icon}
                  <span>{o.label}</span>
                  {o.hint && <span className="dk-combobox-hint">{o.hint}</span>}
                  {o.value === value && <Check size={13} style={{ marginLeft: o.hint ? 4 : "auto" }} />}
                </Command.Item>
              ))}
            </Command.List>
          </Command>
          {footer && (
            <div className="dk-combobox-footer" onClick={() => setOpen(false)}>
              {footer}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Single-choice chips (radio semantics). */
export function Chips<T extends string>({ value, onChange, options, ariaLabel }: { value: T | undefined; onChange: (v: T) => void; options: Option<T>[]; ariaLabel?: string }) {
  return (
    <div className="dk-chips" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" className="dk-chip" aria-checked={o.value === value} onClick={() => onChange(o.value)}>
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Multi-choice chips (toggle semantics). */
export function ChipToggles<T extends string>({ value, onChange, options }: { value: T[]; onChange: (v: T[]) => void; options: Option<T>[] }) {
  return (
    <div className="dk-chips" role="group">
      {options.map((o) => {
        const on = value.includes(o.value);
        return (
          <button key={o.value} type="button" className="dk-chip" aria-pressed={on} onClick={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}>
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Segmented<T extends string>({ value, onChange, options, ariaLabel, size }: { value: T; onChange: (v: T) => void; options: Option<T>[]; ariaLabel?: string; size?: "sm" }) {
  return (
    <div
      className="dk-segmented"
      data-size={size}
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={(e) => {
        const i = options.findIndex((o) => o.value === value);
        if (e.key === "ArrowRight") onChange(options[(i + 1) % options.length].value);
        if (e.key === "ArrowLeft") onChange(options[(i - 1 + options.length) % options.length].value);
      }}
    >
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} tabIndex={o.value === value ? 0 : -1} onClick={() => onChange(o.value)}>
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, label, id }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; id?: string }) {
  return (
    <label className="dk-toggle">
      <Switch.Root className="dk-switch" checked={checked} onCheckedChange={onChange} id={id}>
        <Switch.Thumb className="dk-switch-thumb" />
      </Switch.Root>
      {label}
    </label>
  );
}

export function Checkbox({ checked, onChange, label, ariaLabel }: { checked: boolean | "indeterminate"; onChange: (v: boolean) => void; label?: ReactNode; ariaLabel?: string }) {
  return (
    <label className="dk-toggle">
      <RCheckbox.Root className="dk-checkbox" checked={checked} onCheckedChange={(v) => onChange(v === true)} aria-label={ariaLabel}>
        <RCheckbox.Indicator>{checked === "indeterminate" ? <Minus size={11} strokeWidth={3} /> : <Check size={11} strokeWidth={3} />}</RCheckbox.Indicator>
      </RCheckbox.Root>
      {label}
    </label>
  );
}

export function Slider({ value, onChange, min = 0, max = 100, step = 1, ariaLabel }: { value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; ariaLabel?: string }) {
  return (
    <RSlider.Root className="dk-slider" value={[value]} onValueChange={(v) => onChange(v[0])} min={min} max={max} step={step}>
      <RSlider.Track className="dk-slider-track">
        <RSlider.Range className="dk-slider-range" />
      </RSlider.Track>
      <RSlider.Thumb className="dk-slider-thumb" aria-label={ariaLabel} />
    </RSlider.Root>
  );
}
