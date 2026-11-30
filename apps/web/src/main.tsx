import { createRoot } from "react-dom/client";
import "@fulcrum/react/styles.css";
import "@fulcrum/react/themes.css";
import "@fulcrum/highlight/styles.css";
import "./tokens.css";
import "./fonts.css";
import { createPendingReviews, PendingReviewsProvider } from "./surface/pendingReviews";
import { SurfaceRouter } from "./surface/SurfaceRouter";

createRoot(document.getElementById("root")!).render(<PendingReviewsProvider value={createPendingReviews()}><SurfaceRouter /></PendingReviewsProvider>);
