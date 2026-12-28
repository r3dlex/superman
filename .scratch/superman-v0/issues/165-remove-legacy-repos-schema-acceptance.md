# 165: Remove the legacy `identity.agent.app.repos` schema acceptance

**What to build:** Finish the schema migration started by ticket 164. After ticket 164 stops reading and writing `identity.agent.app.repos` and the spec-kind protected follow-up `spec/superman-v0-remove-repos-config` removes the key from this repository's `superman.config.json`, remove the temporary optional, ignored `repos` property from `schema/config.v1.json` and every compatibility test or code path that accepts it. Configurations that still declare `identity.agent.app.repos` then fail schema validation like any other unknown key; configurations without it validate unchanged. No repository allowlist or strict-pin mode returns.

**Blocked by:** 164, spec/superman-v0-remove-repos-config, spec/superman-v0-deno-bootstrap-retire-activate

**Status:** blocked

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] `schema/config.v1.json` has no `repos` property or required entry under `$defs.app`; `additionalProperties: false` rejects a configuration that still declares it.
- [ ] Red-first schema test asserts a configuration with `identity.agent.app.repos` is rejected; it fails on the base (where the transitional schema accepts the optional property) and passes with this change; a configuration without the field validates unchanged.
- [ ] No tracked `superman.config.json` or test fixture declares `identity.agent.app.repos` (Step C, which removes the protected `.superman/deno-bootstrap/tests/direct-and-raw-gates.test.ts` fixture, is a blocker above).
- [ ] `superman init` output and generated templates remain repo-neutral; no `repos` key is emitted.
