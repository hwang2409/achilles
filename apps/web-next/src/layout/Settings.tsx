import { useEffect, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

type Theme = "dark" | "light" | "system";
const key = "achilles.theme";
const themeNote: Record<Theme, string> = { dark: "Always dark.", light: "Always light.", system: "Follows the OS setting." };

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem(key);
      if (saved === "light" || saved === "system") return saved;
    } catch { /* storage is optional */ }
    return "dark";
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(key, theme); } catch { /* storage is optional */ }
  }, [theme]);
  return [theme, setTheme] as const;
}

function Field({ label, description, children }: { label: string; description: string; children: ReactNode }) {
  return <label className="opt"><span>{label}<small>{description}</small></span>{children}</label>;
}

function Select({ children, ...props }: React.ComponentProps<"select">) {
  return <span className="select-wrap"><select {...props}>{children}</select><Icon name="down" small /></span>;
}

export function Settings({ theme, setTheme }: { theme: Theme; setTheme: (theme: Theme) => void }) {
  return <div className="set">
    <aside className="set-nav" aria-label="Settings sections"><span className="row">General</span><span className="row">Model</span><span className="row">Approvals</span><span className="row">Account</span><span className="row">Keyboard</span><small>Settings preview</small></aside>
    <div className="set-body"><div className="set-inner">
      <h1>General</h1>
      <h2>Appearance</h2>
      <Field label="Theme" description={themeNote[theme]}><Select aria-label="Theme" value={theme} onChange={(event) => {
        const value = event.target.value;
        if (value === "dark" || value === "light" || value === "system") setTheme(value);
      }}><option value="dark">Dark</option><option value="light">Light</option><option value="system">System</option></Select></Field>
      <Field label="Text size" description="Transcript and composer. Interface text stays at 13 px."><Select disabled><option>15 px</option></Select></Field>
      <Field label="Show tool steps" description="Collapse to a count after three steps."><Select disabled><option>First 3</option></Select></Field>
      <h2>Composer</h2>
      <Field label="Vim mode" description="Normal and insert modes in the composer."><input className="tg" type="checkbox" disabled /></Field>
      <Field label="Send with" description="The other key adds a new line."><Select disabled><option>↵</option></Select></Field>
      <h2>Notifications</h2>
      <Field label="Approval needed" description="System notification when a chat waits for you."><input className="tg" type="checkbox" disabled checked readOnly /></Field>
      <Field label="Chat finished" description="Only when the chat is not in the active tab."><input className="tg" type="checkbox" disabled /></Field>
    </div></div>
  </div>;
}
