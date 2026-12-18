# Camp secrets transport contract

`test/secret-version-pact.test.ts` exercises the request body and refusal response in `pacts/secret-version.pact.json`. The managed-secret adapter sends the request through its injected transport and returns a denial on a 403 response.
