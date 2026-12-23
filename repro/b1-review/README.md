# B1 ledger and timing review

Refs #30 and depends on draft PR #32. This is an incomplete review snapshot of four unchanged B1-r4 modules. It is not an installation package and cannot run the VM workflow on its own. Host, VM entry points, deployment assets, private paths, trial evidence and credentials are intentionally absent. The owner-controlled B1-r4 full manifest SHA-256 is `821b173e958e245758eda2c710eee2dd9af708dddd0cac983b0eecd96d7a1ba8`. The full release manifest SHA-256 is `51ce665b2f8cef6f546963ce7626d28f03e5768d60c9646ee130f89f2f72068b`. These values identify the private release and do not describe this subset.

Locally, the full release was previously tested with 99 synthetic tests. A separate SSH rehearsal used an unprivileged temporary ledger and a simulated activation. That rehearsal did not run the production host entry point. Root ledger installation, system units and live targets remain untested. Execution remains HOLD. ACK remains UNKNOWN. This draft does not authorize a trial, configuration change, release or merge.

The complete host transport and safe public configuration still require preparation and review before this draft can satisfy the full B1 submission. Test with `python3 -B -m unittest -v test_public` from this directory. Python requires the `cryptography` package.
