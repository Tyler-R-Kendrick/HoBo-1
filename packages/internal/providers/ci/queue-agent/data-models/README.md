# Enqueue request

The queue adapter sends these variables to the GitHub `enqueuePullRequest` GraphQL mutation. `pullRequest` is the pull request's node ID. `head` is the commit the agent checked and becomes `expectedHeadOid` in the mutation. An updated branch therefore requires checking its new commit before enqueueing.

The consumer contract records the variables the adapter sends. [Merge queue contract](../contracts/github-merge-queue.pact.json)
