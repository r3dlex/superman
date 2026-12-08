/**
 * Byte-stable scaffold templates for the governed vault and OKF v0.2 wiki
 * (spec §5.8, ADR 0012). Emits the exact adopted `vault.json` policy, root
 * `wiki/index.md` declaring quoted `okf_version: "0.2"`, and frontmatter-free
 * `wiki/log.md` with no fabricated timestamps or personal data.
 */
import {
  DEFAULT_VAULT_BUDGETS,
  OKF_CONCEPTS_SPEC_COMMIT,
  OKF_TIMESTAMP_AMENDMENT_COMMIT,
  OKF_VERSION,
  type VaultPolicy,
} from "../vault.ts";

export function vaultPolicyTemplate(): string {
  const policy: VaultPolicy = {
    profile: 1,
    okf: {
      version: OKF_VERSION,
      concepts_spec: OKF_CONCEPTS_SPEC_COMMIT,
      timestamp_amendment: OKF_TIMESTAMP_AMENDMENT_COMMIT,
    },
    write_policy: {
      policy: "gate-1-only",
      raw: "explicit-gate-1-import",
      candidates: "ticket-or-wiki-pr",
      wiki: "ticket-or-wiki-pr",
    },
    budgets_bytes: { ...DEFAULT_VAULT_BUDGETS },
    unknown_controls: "reject",
  };
  return `${JSON.stringify(policy, null, 2)}\n`;
}

export function wikiIndexTemplate(): string {
  return [
    "---",
    `okf_version: "${OKF_VERSION}"`,
    "---",
    "",
    "# Wiki Index",
    "",
    "* [Update Log](log.md) - Chronological history of governed wiki updates.",
    "",
  ].join("\n");
}

export function wikiLogTemplate(): string {
  return [
    "# Wiki Update Log",
    "",
    "Record newest-first `YYYY-MM-DD` headings with one PR-number-keyed entry per PR before review.",
    "",
  ].join("\n");
}
