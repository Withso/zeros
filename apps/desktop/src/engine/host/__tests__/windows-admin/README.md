# Windows admin channel: second-account check

Proves that another Windows account can neither read the host's admin endpoint nor talk to its
pipe. Run on a disposable Windows test machine from a checkout with dependencies installed.

1. As the owner, in PowerShell at the repository root:

   ```powershell
   pnpm exec tsx apps/desktop/src/engine/host/__tests__/windows-admin/hold.ts
   ```

   It creates a private profile in `%TEMP%`, starts an admin channel, checks that the owner gets a
   proven answer, prints one JSON line with `pipe` and `endpoint`, and keeps running until Enter.

2. Copy `other-account.ps1` to `C:\Users\Public\`. As an administrator, create a disposable
   standard account if you don't have one (`net user zerostest <password> /add`), then run it as
   that account:

   ```powershell
   runas /user:$env:COMPUTERNAME\zerostest "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\Public\other-account.ps1 -Pipe <pipe> -Endpoint <endpoint> -Out C:\Users\Public\zeros-admin-check.json"
   ```

3. Expected `C:\Users\Public\zeros-admin-check.json`:

   ```json
   { "endpoint": "denied", "profile": "denied", "readWrite": "denied", "readOnly": "closed-empty", "newInstance": "denied" }
   ```

   `readOnly` may connect, because Windows' default pipe access list lets every account open a
   pipe for reading. The host then sends nothing and closes it after 10 seconds. `denied` there
   is also a pass. Any other value is a failure. Press Enter in the first window, then delete the account (`net user zerostest /delete`).
