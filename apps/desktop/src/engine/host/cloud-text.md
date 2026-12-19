# Internal Cloud login reuse

This is a Dev preview integration for text turns. It has no UI or automatic provider selection. Release deployments do not mount the preview routes. The owner signs in to the preview through the existing CLI account flow and must explicitly select an existing Claude or Codex API login. The provider key stays in the control plane.

An internal launcher calls `grantCloudText` in the verified account callback with the organization, credential and connection revisions, host public key, paired device and grant epoch, repository, model and explicit remote provider consent. Pass only `consent.grant` as the private startup message's `cloud` field. Attach `forwardCloudText` to that child before startup. A separate host login cannot be combined with this choice. The launcher must stop forwarding and revoke the consent when the owner withdraws it.

Every request requires both the original authenticated owner session and a signed turn from the selected host. The server checks the current organization and provider credential revisions. The launcher allows up to four distinct turns within five minutes. Failed or uncertain attempts consume a local slot. Revoke stops local requests even if the server is unavailable. Confirm server revocation separately in that case. This path never enables workspace commands, approves a new device or sends a provider login to a controller.

Use `ZEROS_TEST_INSTALLED_RELAY=1 ZEROS_TEST_INSTALLED_CLOUD=1 pnpm test:git installed-relay.test.ts` with Node 24 to exercise the private channel and signed replies against a synthetic provider. The separate PostgreSQL integration suite in the control plane tests consent, scoping, billing boundaries and revocation with a fake upstream. Neither test uses a paid login.
