# 40: Use lightweight Git Data API for commit tree/parents in audit and merge-ready

**What to build:** Have `superman audit` and `superman merge-ready` read commit metadata (`tree.sha` and `parents[].sha`) from GitHub's lightweight Git Data API commit endpoint (`repos/<repo>/git/commits/<sha>`) instead of the diff-bearing repository commits endpoint (`repos/<repo>/commits/<sha>`), so large commits whose patch payloads exceed `exec`'s 1 MiB stdout limit (such as PR #27 `19be909`) verify cleanly instead of failing with exit code `2`, while malformed or incomplete commit responses still fail closed with exit code `2`.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

- [ ] `superman audit` fetches squash and tested merge commit trees from `repos/<repo>/git/commits/<sha>` (reading top-level `tree.sha`) rather than `repos/<repo>/commits/<sha>`, so commits whose diff payload exceeds 1 MiB verify cleanly without triggering `cannot read commit <sha>`.
- [ ] `superman merge-ready` fetches tested merge parent SHAs from `repos/<repo>/git/commits/<testedMergeSha>` (reading top-level `parents[].sha`) rather than `repos/<repo>/commits/<testedMergeSha>`, so large tested merges whose diff payload exceeds 1 MiB verify cleanly without triggering `cannot read the tested merge`.
- [ ] Both `superman audit` and `superman merge-ready` fail closed with exit code `2` when the Git Data API commit endpoint fails or returns malformed/incomplete `tree.sha` or `parents` metadata.
