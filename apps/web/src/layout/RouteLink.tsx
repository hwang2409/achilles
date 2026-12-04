import type { ComponentProps } from "react";
import { destinationHref, type Destination } from "./destinations";

export type OpenDestination = (item: Destination, hash?: string) => void;

export function RouteLink({ item, open, hash, ...props }: Omit<ComponentProps<"a">, "href"> & {
  item: Destination;
  open: OpenDestination;
  hash?: string;
}) {
  return <a {...props} href={destinationHref(item) + (hash ?? "")} onClick={(event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open(item, hash);
  }} />;
}
