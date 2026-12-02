import type { ComponentProps } from "react";
import { destinationHref, type Destination } from "./destinations";

export type OpenDestination = (item: Destination) => void;

export function RouteLink({ item, open, ...props }: Omit<ComponentProps<"a">, "href"> & {
  item: Destination;
  open: OpenDestination;
}) {
  return <a {...props} href={destinationHref(item)} onClick={(event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open(item);
  }} />;
}
