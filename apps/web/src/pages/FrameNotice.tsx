import { Button } from "../layout/Button";

type Props = { kind: "loading" } | { kind: "missing" | "error" | "unbuilt"; onReload: () => void; detail?: string };

const SAID = {
  missing: "This page has no code yet. Describe it in Page chat.",
  error: "This page hit an error",
  // the server could not rebuild the active revision's bundle (its frame answered 404)
  unbuilt: "This page's compiled code is missing and could not be rebuilt. Open Health in the page menu to see why, or ask the page chat to build it again.",
};

export function FrameNotice(props: Props) {
  if (props.kind === "loading") return <p className="page-frame-notice" role="status">Loading page…</p>;
  const error = props.kind === "error";
  return <div className="page-frame-notice">
    <p role={error ? "alert" : "status"} title={props.detail}>
      {SAID[props.kind]}{props.detail ? `: ${props.detail}` : error ? "." : ""}
    </p>
    <Button onClick={props.onReload}>Reload page</Button>
  </div>;
}
