import { shellHeaders } from "./shell";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createChatCatalogOwner } from "./chat/chatCatalogOwner";
import { createPageCatalogOwner } from "./pages/pageCatalogOwner";
import { createPageDetailOwner } from "./pages/pageDetailOwner";
import { liveConnection } from "./zeta/live";
import { createActiveChatOwner } from "./chat/activeChatOwner";

const root = createRoot(document.getElementById("root")!);
// render and run effects before the load event, so the global Ctrl/Cmd+K listener exists as soon as the page is "loaded".
flushSync(() => root.render(<App catalog={createChatCatalogOwner({ connection: liveConnection() })} pages={createPageCatalogOwner()} page={createPageDetailOwner()}
  chat={createActiveChatOwner(liveConnection(), { shellHeaders })} connection={liveConnection()} />));
