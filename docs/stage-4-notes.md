# Notes for stage 4 (the real GitHub client)

- `getGate(pr)` must look at the pull request's **latest commit** and stay `pending` until that commit has a
  `pit-crew-gate` check. A check on an older commit says nothing about a fix that was just pushed.
- Read all runs with **one list request every 30 seconds** (`GET …/actions/runs?per_page=100`, matched by
  label), not one request per run every 10 seconds. 20 runs at 10 s is 7,200 requests an hour; GitHub allows
  5,000. The `GitHubPort` methods `findRunByLabel` and `getRun` should be served from that one list.
- Git runs with the user's global config switched off (`GIT_CONFIG_GLOBAL=/dev/null`), so a push has to be
  given its token another way (for example `-c http.extraheader=…` from the environment of that one call, or
  a credential helper that reads an environment variable). The token must never be logged, and never appear
  in an error message that carries the command line.
- Test the real clients against a local HTTP server; there are no coverage exclusions for them.
