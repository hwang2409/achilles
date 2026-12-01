import "./shell";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createChatCatalogOwner } from "./chat/chatCatalogOwner";
import { liveConnection } from "./zeta/live";

createRoot(document.getElementById("root")!).render(<App catalog={createChatCatalogOwner({ connection: liveConnection() })} />);
