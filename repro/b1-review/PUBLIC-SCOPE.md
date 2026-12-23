# B1 public review scope

This directory is a review snapshot. It does not authorize, configure, or start a service. The source release is identified by the digests in README.md. The source release and the files in this directory have different contents and must not be interchanged.

| Public file | Source release relationship | Purpose and limitations |
|---|---|---|
| protocol.py, timing.py, wire.py, arming.py | Byte-identical to the four source modules | Local protocol and timing review. The protocol retains its source policy digest and will reject the documentation example. |
| host_entry_review.py | Derived from sender.py with connection settings replaced and execution and transport disabled | Allows reading the reservation, response validation and signed envelope handling. It cannot connect or run as a host client. |
| vm_entry_review.py | Derived from endpoint.py with deployment paths, machine name and dependency import replaced. Material, CLI, relay and entry are disabled | Allows reading account, manager-state, arm, completion and record checks. It cannot act as a VM entry point. |
| fingerprint_review.py | New stub that always raises HOLD | No environment fingerprint is published. |
| *.service.example | New schematic examples. All use deliberately invalid activation conditions and disabled commands | They are not the private six unit files. Do not install or reuse these settings in a VM. |
| example-plan.json | New non-operational documentation example | Contains no actual trial IDs, destinations, accounts, keys or endpoint. It is not a valid source-release policy. |
| test_public.py, test_ledger_review.py | New fixture-only tests | Temporary keys, synthetic ledger and mock transport. No system unit, privileged operation or browser. |

Run the local synthetic checks as a non-root user with Python and `cryptography` installed:

```sh
python3 -B -m unittest -v test_public test_ledger_review
```

The underlying full release has separately recorded local tests. The real SSH rehearsal used a temporary test policy and synthetic manager activation, with a replacement transport. These tests do not prove actual systemd operation, private byte equivalence for the edited files, pidfd stop, observer continuity, persistence of live evidence or independent recovery. A missing response remains UNKNOWN; matching ledger files do not turn missing acknowledgement into PASS.

Before any operational installation, the owner and VM administrator must independently verify the separately controlled full release and its public-to-private mapping, all role and resource choices, dependency versions, bounded root operations, existing account and unit conflicts, explicit installation authority, interruption records, revocation, recovery and non-target interference. The system manager is a common failure domain for units. This documentation is not an installation recipe or a grant of authority.

The private installation bundle, real destinations and connection parameters, private keys, trial evidence, machine identity and environment-specific logs are intentionally not included. Reviewers with authorized access can compare the separately managed fixed release using its signed or independently supplied manifests. Neither the public example nor these public tests authorize changing an existing HOLD.

The underlying fixed source hashes are listed below. The two review entry points differ from these sources and from the generated bundled image. They cannot be used to establish the byte identity of either installed entry point.

| Fixed source | SHA-256 |
|---|---|
| sender.py | `c510705af79f0c16999f3e754e1d66874ada32ec24fbeb5dfa0009622816c2d5` |
| endpoint.py | `f0a3e5d0e603937b179781161e764969b65b0c08ce4bdd09b08f4c5726d0d47a` |
| policy.json | `31f9f40028ff9b3c5318fe9cdf82b22000990df55a6ef903daf48b62edc7bbf4` |
| image/host.py | `6afc68ea2bf60cb6a484ba3a08770d2fb8107a789cce03896d737efa67e5c99d` |
| image/gate.py | `e0df8c329f5278e8392e40f52318438c73be441dfaef5e875d8d130a5c2879ca` |

The source policy, deployment and enrollment code, direct retrieval tool, actual unit settings and full private test suite are not in this PR. They need separate authorized inspection. The schematic plan, replacement paths and disabled unit examples have never been tested as installation configuration. No conclusions about live target isolation or preservation follow from the public tests.
