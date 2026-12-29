# iCloud.js
*iCloud.js is an independent project, and is not affiliated, endorsed, recommended by or otherwise affiliated with Apple Inc.*

iCloud.js is a library for interacting with Apple's iCloud services for Node.js.

## Thanks

This library would not be possible without the help of:

 - [pyicloud](https://github.com/picklepete/pyicloud)
 - [iCloud Photos Sync](https://github.com/steilerDev/icloud-photos-sync)


## Usage

Check the [examples](https://github.com/foxt/icloud.js/tree/master/test), or read the [API reference](https://foxt.dev/icloud.js/classes/index.default.html)

### Basic example

When MFA is required, `authenticate()` requests a code on your trusted Apple devices before returning with status `MfaRequested`.

```js
// for TypeScript, use:
import iCloud from "icloudjs";
// for JavaScript, use:
const { default: iCloud } = require('icloudjs');


const icloud = new iCloud({
    username: "johnny.appleseed@icloud.com",
    password: "hunter2",
    saveCredentials: true,
    trustDevice: true,
    authMethod: "srp"
})
await icloud.authenticate()
console.log(icloud.status)
if (icloud.status === "MfaRequested") {
    await icloud.provideMfaCode("123456")
}
await icloud.awaitReady;
console.log("Hello, " + icloud.accountInfo.dsInfo.fullName)
return icloud
```

### Reusing a session without a password

Set `saveSession: true` to save the session token after a successful login. This is separate from `saveCredentials`: the session file contains the account name and tokens, never the password. Files are written atomically with owner-only permissions (`0600`) in `dataDirectory`.

```js
const icloud = new iCloud({
    dataDirectory: "./credentials",
    saveSession: true,
    saveCredentials: false,
    useKeychain: false,
    trustDevice: true,
    authMethod: "srp"
});

// First login: supply your username/password to authenticate(), then complete MFA.
// Later runs: no username/password is needed when this directory has one session.
await icloud.authenticate();
```

`authenticate()` tries the saved token before using credentials. It exchanges that token for fresh service cookies. Specify `username` if the directory contains sessions for multiple accounts.

For interactive applications, call `await icloud.restoreSession()` first. It never uses a password or keychain. If it returns `false`, ask for credentials and call `authenticate(username, password)`, handling `MfaRequested` as usual. An expired session retains its username in `icloud.options.username`. Network/server errors propagate instead of triggering a new sign-in. Apple controls session expiry; there is no fixed lifetime guaranteed by this library.

`node test/authenticate.js` demonstrates this flow. Set `ICLOUD_DATA_DIRECTORY` to select the session directory (default: `~/.icloud`). When a new sign-in is needed, it uses `ICLOUD_USERNAME` and `ICLOUD_PASSWORD` if nonempty, and prompts for missing values only in an interactive terminal. A saved session supplies the username when available. Headless runs exit with status 1 if credentials or a 2FA code are needed; a valid saved session requires neither environment variable. The REPL opens only in interactive runs.

