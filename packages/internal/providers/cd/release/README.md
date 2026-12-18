# Release diagnostics

The CLI passes `releaseDiagnostics` to the CD reconciler for release and relay deployments. It supplies operator guidance for npm authentication and missing provenance, and validates credential references and scopes in structured GitHub Pages and OCI registry refusals. Observations retain the registered code and its fixed remediation. Raw provider messages, remediations and subjects are dropped.
