const iCloud = require("../build/index.js").default;
const input = require("input");

module.exports = (async() => {
    const icloud = new iCloud({
        username: process.env.ICLOUD_USERNAME || undefined,
        password: process.env.ICLOUD_PASSWORD || undefined,
        dataDirectory: process.env.ICLOUD_DATA_DIRECTORY || undefined,
        saveCredentials: false,
        saveSession: true,
        useKeychain: false,
        trustDevice: true,
        authMethod: "srp"
    });
    icloud.awaitReady.catch(() => {});
    if (!await icloud.restoreSession()) {
        let { username, password } = icloud.options;
        if (!username) {
            if (!process.stdin.isTTY) throw new Error("No saved session. Set ICLOUD_USERNAME or run interactively to sign in.");
            username = await input.text("Username");
        }
        if (!password) {
            if (!process.stdin.isTTY) throw new Error("No valid saved session. Set ICLOUD_PASSWORD or run interactively to sign in again.");
            password = await input.password("Password");
        }
        await icloud.authenticate(username, password);
    }
    console.log(icloud.status);
    if (icloud.status === "MfaRequested") {
        if (!process.stdin.isTTY) throw new Error("2FA required. Run interactively to enter the code.");
        const mfa = await input.text("MFA Code");
        await icloud.provideMfaCode(mfa);
    }
    await icloud.awaitReady;
    console.log(icloud.status);
    console.log("Hello, " + icloud.accountInfo.dsInfo.fullName);
    if (require.main === module && process.stdin.isTTY) {
        console.log("Entering REPL, icloud is available as 'icloud'");
        require("node:repl").start().context.icloud = icloud;
    }
    return icloud;
})();

if (require.main === module) {
    module.exports.catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
