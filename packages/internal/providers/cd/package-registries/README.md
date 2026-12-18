# Package registries for HoBo CD

Import `registrySources` from `@hobo/cd-package-registries/sources` and pass it to the CD composition to discover package versions and map registry notifications to subscriptions. The adapters check the published digest or hash the downloaded artifact before recording Freight.
