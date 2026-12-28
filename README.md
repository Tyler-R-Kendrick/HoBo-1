# HoBo public Jog lifecycle

This one-shot workflow compiles the [HoBo request](.hobo/probe.yml) with [the pinned SDK](https://github.com/Hobo-Labs/HoBo/commit/d8d2071c592244b41ee3292eaa1d914c41e7e07f). The planner uses the compiled machine requirements and the SDK's provider selection locally. It permits Jog for this one public repository, checks revocation and rejects a different repository or a request that exceeds the machine size. GitHub assigns the native runner.

The payload checks the repository, owner, commit, run, attempt and actual Jog runner. It binds an action claim using HoBo's SQLite fleet store. The action measures CPU and RAM and removes its scratch file. The job settles the claim, reopens the database, checks that replay releases no more capacity and removes the ledger. A fail-fast sibling watches the GitHub job and limits the wait for Jog once that sibling starts.

Once GitHub reports success, the ledger job fetches the completed job for that attempt. The HoBo placement ledger replays its timing and identity with a test reservation and test price. A second case starts with a missing quote and a different payer. Both cases require exactly one receipt, one usage entry, no remaining hold and no change on duplicate completion. Each case has an independent ledger.

The test uses the read-only GitHub job token. It has no production writer. It cannot attest to a hosted relay decision, hosted settlement, retirement of a provider machine or a charge to a Jog account.

## Evidence

[Run 52206759306](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52206759306) passed all four jobs at [c08f8fe](https://github.com/Tyler-R-Kendrick/HoBo-1/commit/c08f8fedd2e3df91303b31091064e91d8cabbe6b). The [payload](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52206759306/job/161441092595) measured two CPUs and 8,336,297,984 bytes of RAM. The [ledger job](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52206759306/job/161441251818) checked both immediate and delayed pricing against this job ID.

Run `node verify.mjs` on Node 24 to cross-check the selected public GitHub and action fields in [receipt.json](receipt.json) and reject 31 altered records. The script checks consistency. The GitHub job logs are the independent source.
