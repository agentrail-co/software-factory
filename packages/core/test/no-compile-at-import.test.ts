// Importing a validator module must not compile its schemas: every CLI command pays for the
// import, including `factory --version`. A compile belongs to the first validation.
import Ajv from "ajv";
import { expect, it, vi } from "vitest";

it("envelope and commit compiles nothing at import", async () => {
  const compile = vi.spyOn(Ajv.prototype, "compile");
  await import("../src/envelope.ts");
  await import("../src/commit.ts");
  expect(compile).not.toHaveBeenCalled();
  compile.mockRestore();
});
