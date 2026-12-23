import { expect, test } from "vitest";
import { npmrcTemplate, provisionArgv, provisioningErrors } from "../src/provision.ts";

test("the approved provisioning suppresses lifecycle scripts and the pnpmfile", () => {
  const argv = provisionArgv();
  expect(argv).toEqual(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]);
  expect(provisioningErrors(argv, npmrcTemplate(), { LEFTHOOK: "0" })).toEqual([]);
});

test("provisioningErrors reports both missing suppression and LEFTHOOK=0 when lifecycle scripts are unsuppressed", () => {
  const unsuppressed = ["pnpm", "install", "--frozen-lockfile"];
  expect(provisioningErrors(unsuppressed, undefined, { LEFTHOOK: "0" })).toEqual([
    "provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc",
    "provision: LEFTHOOK is not a lifecycle-script suppression",
  ]);
});

test("provisioningErrors reports only missing suppression when LEFTHOOK is unset", () => {
  const unsuppressed = ["pnpm", "install", "--frozen-lockfile"];
  expect(provisioningErrors(unsuppressed, undefined, {})).toEqual([
    "provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc",
  ]);
});

test("provisioningErrors accepts LEFTHOOK=0 once the reviewed .npmrc suppresses lifecycle scripts", () => {
  const unsuppressed = ["pnpm", "install", "--frozen-lockfile"];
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

test("postinstall and install-scripts are also native installers", () => {
  for (const installer of ["postinstall", "install-scripts"]) {
    expect(
      provisioningErrors(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", installer], undefined, {}),
    ).toEqual(["provision: a native Lefthook installer is not allowed"]);
  }
});

test("the reviewed .npmrc suppression accepts whitespace around the value", () => {
  const argv = ["pnpm", "install", "--frozen-lockfile"];
  expect(provisioningErrors(argv, "ignore-scripts =true", {})).toEqual([]);
  expect(provisioningErrors(argv, "ignore-scripts= true", {})).toEqual([]);
  expect(provisioningErrors(argv, "ignore-scripts=true ", {})).toEqual([]);
});

test("the reviewed .npmrc suppression is a whole-line, anchored match", () => {
  const argv = ["pnpm", "install", "--frozen-lockfile"];
  const message = "provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc";
  expect(provisioningErrors(argv, "ignore-scripts=true false", {})).toEqual([message]);
  expect(provisioningErrors(argv, "x ignore-scripts=true", {})).toEqual([message]);
  expect(provisioningErrors(argv, "ignore-scripts=true\nignore-scripts=false\n", {})).toEqual([message]);
  expect(provisioningErrors(argv, "ignore-scripts=true\n  ignore-scripts=false\n", {})).toEqual([message]);
  expect(provisioningErrors(argv, "  ignore-scripts=true\n", {})).toEqual([]);
});
