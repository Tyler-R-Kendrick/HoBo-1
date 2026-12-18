# Resolution engine contract

An engine receives one file's conflict regions and returns its proposed replacement for each region. Integrations can import the synchronous-message Pact from `@hobo/ci-agent-core/contracts/resolution-engine.pact.json` to exercise their engine against the same requests and responses. [Resolution engine Pact](resolution-engine.pact.json)

The queue adapter runs the requests through its AI SDK mock model, checks the prompt and submits the answers to the core resolver. One interaction verifies that an answer with a missing region fails. [Executable consumer contract](../../../providers/ci/queue-agent/contracts/resolution-engine.consumer.test.ts)
