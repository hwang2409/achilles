import { FrameNotice } from "./FrameNotice";
import { PageFrame, type FrameIdentity } from "./PageFrame";

type Props = { status: "loading" } | { onReload: () => void } & (
  { status: "missing" | "error" } | { status: "ready"; frame: FrameIdentity }
);

// The owner supplies the host-only credential and refreshes the frame identity on reload.
// Render loading while refreshing so retry remounts the document even at the same revision.
export function PageFrameState(props: Props) {
  if (props.status === "loading") return <FrameNotice kind="loading" />;
  if (props.status === "ready") return <PageFrame {...props.frame} onReload={props.onReload} />;
  return <FrameNotice kind={props.status} onReload={props.onReload} />;
}
