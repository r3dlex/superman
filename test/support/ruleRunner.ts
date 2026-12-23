import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { matchesAny } from "../../src/glob.ts";

export type RuleViolation = {
  message: string;
  file?: string;
  line?: number;
  fix?: string;
};

export type LoadedRuleSet = {
  rules: Record<
    string,
    {
      description?: string;
      check: (ctx: {
        scopedFiles: string[];
        glob: (pattern: string) => Promise<string[]>;
        readFile: (path: string) => Promise<string>;
        report: { violation: (v: RuleViolation) => void };
      }) => Promise<void>;
    }
  >;
};

export function loadRuleModuleFromSource(code: string): LoadedRuleSet {
  const stripped = stripTypeScriptTypes(code, { mode: "strip" });
  const body = stripped.replace(/\bexport\s+default\s+/u, "globalThis.__loadedRuleSet = ");
  const sandbox: Record<string, unknown> = {};
  sandbox.globalThis = sandbox;
  runInNewContext(body, sandbox);
  return sandbox.__loadedRuleSet as LoadedRuleSet;
}

export async function runRuleSetOnFiles(
  ruleSet: LoadedRuleSet,
  files: Record<string, string>,
  scopedFiles: string[] = Object.keys(files),
): Promise<{ rule: string; violation: RuleViolation }[]> {
  const findings: { rule: string; violation: RuleViolation }[] = [];
  for (const [rule, def] of Object.entries(ruleSet.rules)) {
    await def.check({
      scopedFiles,
      glob: async (pattern) => Object.keys(files).filter((path) => matchesAny([pattern], path)),
      readFile: async (path) => files[path] ?? "",
      report: {
        violation: (violation) => {
          findings.push({ rule, violation });
        },
      },
    });
  }
  return findings;
}
