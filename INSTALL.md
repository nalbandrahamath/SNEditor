# Installing SN Editor

Download the file for your computer from the latest release page.

| Your computer | Download |
|---|---|
| Mac with Apple silicon (M1, M2, M3, M4…) | `SN-Editor-<version>-mac-arm64.dmg` |
| Intel Mac | `SN-Editor-<version>-mac-x64.dmg` |
| Windows | `SN-Editor-<version>-win-setup.exe` |

Not sure which Mac you have? Apple menu › **About This Mac**: "Chip: Apple M…" means Apple silicon, "Processor: Intel" means Intel.

## macOS

1. Open the `.dmg` and drag **SN Editor** onto **Applications**.
2. The first time only: in Applications, **right-click SN Editor › Open**, then click **Open**. macOS asks because the app isn't from the App Store or notarized by Apple.
   - If macOS says the app "is damaged" or offers only **Move to Trash**, open Terminal and run `xattr -dr com.apple.quarantine "/Applications/SN Editor.app"`, then open it again.
   - On recent macOS versions you may need **System Settings › Privacy & Security**, scroll down, **Open Anyway**.
3. After that it opens normally.

**Updates:** when a new version is out, the bottom-right of the window shows **Update … available**. Click it to download the new `.dmg` and install it the same way. Your instances and settings are kept.

## Windows

1. Run `SN-Editor-<version>-win-setup.exe`.
2. If Windows shows "Windows protected your PC", click **More info › Run anyway**. Windows shows this because the installer isn't code-signed.
3. Choose where to install (no admin rights needed for "Only for me"), then finish. SN Editor is in the Start menu.

**Updates** download by themselves. When one is ready, the status bar shows **Restart to update**. Otherwise it installs the next time you quit.

No installer allowed? Use `SN-Editor-<version>-win-x64-portable.exe`. It runs without installing, but doesn't update itself.

## First run

1. **Instances › +**: enter your instance (`dev12345` or `https://company.service-now.com`), your ServiceNow **user ID** (not your email) and your password. SSO-only accounts can't sign in this way; ask your admin for a local account.
2. Optional, for the AI assistant: click the gear in the Assistant panel and paste an Anthropic API key from console.anthropic.com.

Passwords and keys are stored encrypted with your computer's secure storage (Keychain or Windows DPAPI) and never leave your machine except to sign in.

## Uninstall

- **macOS:** drag SN Editor from Applications to the Trash. To also remove saved instances: `~/Library/Application Support/SN Editor`.
- **Windows:** Settings › Apps › SN Editor › Uninstall. Saved data: `%APPDATA%\SN Editor`.
