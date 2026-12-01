import "./shell";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createChatCatalogOwner } from "./chat/chatCatalogOwner";
import { createPageCatalogOwner } from "./pages/pageCatalogOwner";
import { createPageDetailOwner } from "./pages/pageDetailOwner";
import { liveConnection } from "./zeta/live";

createRoot(document.getElementById("root")!).render(<App catalog={createChatCatalogOwner({ connection: liveConnection() })} pages={createPageCatalogOwner()} page={createPageDetailOwner()} />);
