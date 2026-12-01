import { Button } from "../layout/Button";

type Props = { kind: "loading" } | { kind: "missing" | "error"; onReload: () => void; detail?: string };

export function FrameNotice(props: Props) {
  if (props.kind === "loading") return <p className="page-frame-notice" role="status">loading page…</p>;
  const error = props.kind === "error";
  return <div className="page-frame-notice">
    <p role={error ? "alert" : "status"} title={props.detail}>
      {error ? "this page hit an error" : "no compiled page yet"}{props.detail ? `: ${props.detail}` : ""}
    </p>
    <Button onClick={props.onReload}>reload page</Button>
  </div>;
}
