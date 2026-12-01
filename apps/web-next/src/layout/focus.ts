// focus the first connected element that is laid out (not display:none); hidden responsive controls are skipped.
export function focusFirstVisible(elements: (Element | null | undefined)[]) {
  elements.find((element): element is HTMLElement => element instanceof HTMLElement && element.isConnected && element.getClientRects().length > 0)?.focus();
}
