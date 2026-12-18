# Headless CLI checks

These commands run from the source checkout with Node 24 and a frozen dependency install. The examples use `zeros` for `node --import tsx apps/desktop/src/cli.ts`. Use separate disposable profiles per environment. The desktop launcher and production controller remain disabled for remote admission.

## Sign in to a Dev preview

Use the preview slot and lease from the Dev operator. Run in an interactive terminal. Choose an unlock phrase of at least 12 characters for the local encrypted record. It is independent of the password used in the browser.

```sh
zeros login --preview <slot>/<lease>
zeros whoami --preview <slot>/<lease>
zeros logout --preview <slot>/<lease>
```

Enter the temporary sign-in code only at the address printed by the CLI. The preview verifies the account before it can be saved. The CLI stores an encrypted login per lease under the user's home in `.zeros-cli-dev`. It never imports desktop credentials. A new sign-in requires signing out of the old one first. Sign out while the preview is still running. An unsuccessful server revocation leaves the encrypted record in place for retry. Signing out of the CLI does not revoke separate host grants.

## Review an existing pairing

Use the disposable SSH test setup in [the controller guide](../../../electron/remote-hosts/driver/README.md). Start the fixture host and approve a repository first. When the controller confirms its signed request, the owner can review it from the host terminal.

```sh
zeros connect <comparison-code> --profile <host-directory>
zeros devices --profile <host-directory> --json
zeros disconnect <controller-id> --profile <host-directory>
zeros host stop --profile <host-directory>
```

The six characters compare a single pending signed pairing. They cannot locate a host, establish transport or grant access alone. The owner still selects the permissions for each repository and approves explicitly. Use `zeros host pairing review` to enter the comparison code at a prompt instead of on the command line.

The devices list excludes revoked controllers. `zeros host grants list` includes their history. Disconnect permanently revokes the selected controller. Shutdown goes through the same private administrator channel. It acknowledges the request before the foreground host drains. Wait for that process to finish before restarting. These device commands apply to the Mac and Linux foreground host. Windows currently runs the separate inherited-channel harness.

## Host diagnostics and provider sign-in

```sh
zeros host doctor --json
zeros agents list
zeros agents status claude
zeros agents login codex
```

Doctor and list inspect standard install locations without running any provider. Status runs the provider's own check in an isolated temporary working directory. A status check can contact the provider. Login starts an interactive provider command on the host. Use a trusted installation. The provider stores its credentials under the host account. No controller receives those credentials or gains permission to use them from this command. The Cursor CLI login is separate from the SDK account selected in Zeros.
