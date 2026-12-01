import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "bun:test";
import { App } from "./App";

afterEach(cleanup);

test("renders the achilles main landmark", () => {
  render(<App />);
  expect(screen.getByRole("main").textContent).toBe("achilles");
});
