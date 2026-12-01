import { expect, test } from "vitest";
import { npmrcTemplate, provisionArgv, provisioningErrors } from "../src/provision.ts";

test("the approved provisioning suppresses lifecycle scripts and the pnpmfile", () => {
  const argv = provisionArgv();
  expect(argv).toEqual(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]);
  expect(provisioningErrors(argv, npmrcTemplate(), { LEFTHOOK: "0" })).toEqual([]);
});

test("LEFTHOOK=0 alone is not a lifecycle-script suppression", () => {
  const unsuppressed = ["pnpm", "install", "--frozen-lockfile"];
  expect(provisioningErrors(unsuppressed, undefined, { LEFTHOOK: "0" })).toEqual([
    "provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc",
    "provision: LEFTHOOK is not a lifecycle-script suppression",
  ]);
  // Without LEFTHOOK set, only the missing suppression is reported.
  expect(provisioningErrors(unsuppressed, undefined, {})).toEqual([
    "provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc",
  ]);
  // The reviewed .npmrc suppresses lifecycle scripts, so LEFTHOOK is no longer a finding.
  expect(provisioningErrors(unsuppressed, npmrcTemplate(), { LEFTHOOK: "0" })).toEqual([]);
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
