import { expect, test } from "vitest";
import { npmrcTemplate, provisionArgv, provisioningErrors } from "../src/provision.ts";

test("the approved provisioning suppresses lifecycle scripts and the pnpmfile", () => {
  const argv = provisionArgv();
  expect(argv).toEqual(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]);
  expect(provisioningErrors(argv, npmrcTemplate(), { LEFTHOOK: "0" })).toEqual([]);
});

test("LEFTHOOK=0 alone is not a lifecycle-script suppression", () => {
  const errors = provisioningErrors(["pnpm", "install", "--frozen-lockfile"], undefined, { LEFTHOOK: "0" });
  expect(errors).toContain("provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc");
  expect(errors).toContain("provision: LEFTHOOK is not a lifecycle-script suppression");
});

test("a missing frozen lockfile, a force flag and a native installer are refused", () => {
  expect(provisioningErrors(["pnpm", "install", "--ignore-scripts"], undefined, {})).toContain(
    "provision: --frozen-lockfile is required",
  );
  expect(
    provisioningErrors(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--force"], undefined, {}),
  ).toContain("provision: --force is not allowed");
  expect(
    provisioningErrors(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "lefthook"], undefined, {}),
  ).toContain("provision: a native Lefthook installer is not allowed");
});
