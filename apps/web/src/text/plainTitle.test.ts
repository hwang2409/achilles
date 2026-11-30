import { expect, test } from "bun:test";
import { plainTitle } from "./plainTitle";

test.each([
  ["# Orchestrate the release", "Orchestrate the release"],
  ["> - 1. **fix** `parser`", "fix parser"],
  ["__init__ cleanup", "__init__ cleanup"],
  ["#", "#"],
])("plainTitle(%p) is %p", (title, plain) => expect(plainTitle(title)).toBe(plain));
