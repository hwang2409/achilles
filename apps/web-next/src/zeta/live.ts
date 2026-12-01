import { createConnection, type Connection } from "./connection";

let connection: Connection | null = null;

/** The one zeta connection of this document: zeta allows one controller per document. */
export function liveConnection() {
  return connection ??= createConnection({ origin: location.origin });
}
