import type { AnchorHTMLAttributes, ButtonHTMLAttributes, Ref } from "react";

// the one button: style.css draws each variant from the tokens, so a module never styles its own action.
// secondary is the default; primary is the one main action on a screen
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const classOf = (variant: ButtonVariant, className?: string) =>
  ["ui-button", variant !== "secondary" && `ui-button-${variant}`, className].filter(Boolean).join(" ");

export function Button({ variant = "secondary", className, type = "button", ref, ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; ref?: Ref<HTMLButtonElement> }) {
  return <button ref={ref} type={type} className={classOf(variant, className)} {...props} />;
}

// a navigation that looks like a button keeps its href, so it opens in a new tab and shows its address
export function ButtonLink({ variant = "secondary", className, ref, ...props }:
  AnchorHTMLAttributes<HTMLAnchorElement> & { variant?: ButtonVariant; ref?: Ref<HTMLAnchorElement> }) {
  return <a ref={ref} className={classOf(variant, className)} {...props} />;
}
