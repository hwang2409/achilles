// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { beforeEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { forgetRowWrites } from "./zeta/rowState";

const registrationKey = Symbol.for("achilles.happy-dom.registered");
const processState = globalThis as typeof globalThis & { [registrationKey]?: boolean };
if (!processState[registrationKey]) {
  GlobalRegistrator.register({ url: "http://localhost/" });
  processState[registrationKey] = true;
}
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// bun runs every test file in one process: each test starts with no remembered row writes and at "/"
beforeEach(() => {
  forgetRowWrites();
  history.replaceState(null, "", "/");
});
