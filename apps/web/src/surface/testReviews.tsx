import { useState, type ReactElement, type ReactNode } from "react";
import { createPendingReviews, PendingReviewsProvider } from "./pendingReviews";

// tests only: each rendered view gets its own review store, as each app does from its root
function Reviews({ children }: { children: ReactNode }) {
  const [reviews] = useState(createPendingReviews);
  return <PendingReviewsProvider value={reviews}>{children}</PendingReviewsProvider>;
}
export const withReviews = <R,>(render: (ui: ReactElement, options: { wrapper: typeof Reviews }) => R) => (ui: ReactElement) => render(ui, { wrapper: Reviews });
