import { shellHeaders } from "./shell";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createChatCatalogOwner } from "./chat/chatCatalogOwner";
import { createPageCatalogOwner } from "./pages/pageCatalogOwner";
import { createPageDetailOwner } from "./pages/pageDetailOwner";
import { liveConnection } from "./zeta/live";
import { createActiveChatOwner } from "./chat/activeChatOwner";
import { legacyAddress } from "./layout/legacyAddress";

const root = createRoot(document.getElementById("root")!);
// render and run effects before the load event, so the global Ctrl/Cmd+K listener exists as soon as the page is "loaded".
const start = () => flushSync(() => root.render(<App catalog={createChatCatalogOwner({ connection: liveConnection() })} pages={createPageCatalogOwner()} page={createPageDetailOwner()}
  chat={createActiveChatOwner(liveConnection(), { shellHeaders })} connection={liveConnection()} />));
// an old app address (a bookmark, history, an eval task) first becomes the current address of the same chat or page
const legacy = legacyAddress(location);
if (legacy === null) start();
else void Promise.resolve(legacy).then((path) => { history.replaceState(null, "", path); start(); });
