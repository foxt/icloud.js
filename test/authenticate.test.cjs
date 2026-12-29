const assert = require("node:assert/strict");
const { mkdtemp, readFile, readdir, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");
const { Response } = require("node-fetch");

let responses;
let directory;
let icloud;
const requests = [];

// Exercise the real authentication code with simulated Apple responses.
// Unexpected requests fail locally without contacting Apple.
require.cache[require.resolve("node-fetch")].exports = async (url, options = {}) => {
    requests.push({ url, ...options });
    const expected = responses.shift();
    assert.ok(expected, `Unexpected request: ${url}`);
    assert.equal(new URL(url).pathname, expected.path);
    assert.equal(options.method || "GET", expected.method);
    return new Response(expected.rawBody ?? JSON.stringify(expected.body), {
        status: expected.status,
        headers: expected.headers
    });
};

const iCloud = require("../build/index.js").default;

beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "icloud-mfa-test-"));
    requests.length = 0;
    responses = [
        {
            path: "/appleauth/auth/signin/init", method: "POST", status: 200,
            body: { protocol: "s2k", salt: "c2FsdA==", b: Buffer.alloc(256, 1).toString("base64"), iteration: 1, c: "challenge" },
        },
        {
            path: "/appleauth/auth/signin/complete", method: "POST", status: 409,
            body: { authType: "hsa2" },
            headers: {
                "X-Apple-ID-Session-Id": "signin-session",
                "X-Apple-Session-Token": "signin-token",
                scnt: "signin-scnt",
                "set-cookie": "aasp=signin-cookie; Path=/; Secure",
            },
        },
        {
            path: "/appleauth/auth/verify/trusteddevice/securitycode", method: "PUT", status: 202,
            body: { trustedDeviceCount: 2 },
            headers: {
                "X-Apple-ID-Session-Id": "push-session",
                "X-Apple-Session-Token": "push-token",
                scnt: "push-scnt",
                "set-cookie": "aasp=push-cookie; Path=/; Secure",
            },
        },
        {
            path: "/appleauth/auth/verify/trusteddevice/securitycode", method: "POST", status: 204,
            headers: {
                "X-Apple-ID-Session-Id": "verified-session",
                "X-Apple-Session-Token": "verified-token",
                scnt: "verified-scnt",
            },
        },
        {
            path: "/appleauth/auth/2sv/trust", method: "GET", status: 200,
            headers: { "X-Apple-Session-Token": "trusted-token", "X-Apple-TwoSV-Trust-Token": "trust-token" },
        },
        {
            path: "/setup/ws/1/accountLogin", method: "POST", status: 200,
            body: { dsInfo: { fullName: "Test User" }, webservices: {} },
            headers: { "set-cookie": "X-APPLE-WEBAUTH-TOKEN=cloud-token; Path=/; Secure" },
        },
        { path: "/setup/ws/1/requestWebAccessState", method: "POST", status: 200, body: {} },
    ];
    icloud = new iCloud({
        username: "test@example.com",
        password: "test-password",
        dataDirectory: directory,
        authMethod: "srp",
        trustDevice: true,
        logger: "Silent"
    });
    // authenticate() rejects both its own promise and awaitReady on failure.
    icloud.awaitReady.catch(() => {});
});

afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
});

for (const status of [200, 204, 409]) {
    test(`requests a code and completes verification with HTTP ${status}`, async () => {
        responses[3].status = status;
        if (status === 409) responses[3].body = { securityCode: { valid: true } };
        const states = [];
        icloud.on("MfaRequested", () => {
            assert.equal(requests.at(-1).method, "PUT", "Request the notification before emitting MfaRequested");
            states.push(icloud.status);
        });
        await icloud.authenticate();
        assert.equal(icloud.status, "MfaRequested");
        assert.deepEqual(states, ["MfaRequested"]);
        assert.equal(requests.length, 3);
        assert.equal(requests[2].headers["X-Apple-ID-Session-Id"], "signin-session");
        assert.equal(requests[2].headers.scnt, "signin-scnt");
        assert.equal(requests[2].headers.Cookie, "aasp=signin-cookie");
        assert.equal(requests[2].body, undefined);
        await icloud.provideMfaCode("012345");
        await icloud.awaitReady;
        assert.equal(responses.length, 0);
        assert.equal(requests[3].headers["X-Apple-ID-Session-Id"], "push-session");
        assert.equal(requests[3].headers.scnt, "push-scnt");
        assert.equal(requests[3].headers.Cookie, "aasp=push-cookie");
        assert.deepEqual(JSON.parse(requests[3].body), { securityCode: { code: "012345" } });
        assert.equal(requests[4].headers["X-Apple-ID-Session-Id"], "verified-session");
        assert.equal(requests[4].headers.scnt, "verified-scnt");
        assert.equal(requests[4].headers.Cookie, "aasp=push-cookie");
        assert.deepEqual(JSON.parse(requests[5].body), { dsWebAuthToken: "trusted-token", trustToken: "trust-token" });
        assert.equal(icloud.status, "Ready");
        assert.equal(await readFile(`${icloud.authStore.tknFile}-${Buffer.from("test@example.com").toString("base64")}`, "utf8"), "trust-token");
    });
}

test("keeps a unique frame per sign-in through MFA and device trust", async () => {
    const secondLogin = responses.slice();
    await icloud.authenticate();
    await icloud.provideMfaCode("012345");
    const frame = requests[0].headers["X-Apple-Frame-Id"];
    assert.ok(frame);
    for (const request of requests.slice(0, 5)) {
        assert.equal(request.headers["X-Apple-Frame-Id"], frame);
        assert.equal(request.headers["X-Apple-OAuth-State"], frame);
    }
    assert.equal(requests[5].headers["X-Apple-Frame-Id"], undefined);
    responses = secondLogin;
    await icloud.authenticate();
    assert.notEqual(requests[7].headers["X-Apple-Frame-Id"], frame);
});

for (const status of [503, 200]) {
    test(`reports HTTP ${status} without exposing sign-in HTML or attempting a password proof`, async () => {
        responses[0] = {
            path: "/appleauth/auth/signin/init", method: "POST", status,
            headers: { "content-type": "text/html" }, rawBody: "<html>private details</html>"
        };
        await assert.rejects(icloud.authenticate(), error => {
            assert.match(error.message, new RegExp("HTTP " + status));
            assert.doesNotMatch(error.message, /<html>|private details|Unexpected token/);
            return true;
        });
        assert.equal(requests.length, 1);
    });
}

test("preserves session headers omitted by MFA responses", async () => {
    responses[2].headers = {};
    responses[3].headers = {};
    await icloud.authenticate();
    await icloud.provideMfaCode("012345");
    assert.equal(requests[3].headers["X-Apple-ID-Session-Id"], "signin-session");
    assert.equal(requests[4].headers.scnt, "signin-scnt");
    assert.equal(requests[4].headers.Cookie, "aasp=signin-cookie");
});

for (const status of [401, 429, 500]) {
    test(`does not emit MfaRequested after notification request fails with HTTP ${status}`, async () => {
        responses[2].status = status;
        let requested = false;
        icloud.on("MfaRequested", () => { requested = true; });
        await assert.rejects(icloud.authenticate(), /Unable to request MFA code/);
        await assert.rejects(icloud.awaitReady, /Unable to request MFA code/);
        assert.equal(requested, false);
        assert.equal(requests.length, 3);
        assert.equal(icloud.status, "Error");
    });
}

for (const verification of [
    { status: 400, body: { securityCode: { valid: false } } },
    { status: 409, body: { securityCode: { valid: false } } },
    { status: 409, body: {} },
    { status: 409, body: { securityCode: { valid: true } }, headers: {} }
]) {
    test(`rejects unsuccessful verification: ${JSON.stringify(verification)}`, async () => {
        Object.assign(responses[3], verification);
        await icloud.authenticate();
        await assert.rejects(icloud.provideMfaCode("012345"), /Unable to verify MFA code/);
        assert.equal(requests.length, 4, "Must not trust a rejected code");
        assert.equal(icloud.status, "MfaRequested");
        assert.equal(icloud.authStore.sessionToken, "push-token");
    });
}

test("does not request a code when the saved trust token is accepted", async () => {
    await writeFile(`${icloud.authStore.tknFile}-${Buffer.from("test@example.com").toString("base64")}`, "saved-trust-token");
    responses[1].status = 200;
    responses.splice(2, 3);
    await icloud.authenticate();
    await icloud.awaitReady;
    assert.deepEqual(JSON.parse(requests[1].body).trustTokens, ["saved-trust-token"]);
    assert.equal(responses.length, 0);
    assert.equal(icloud.status, "Ready");
    assert.equal(requests.some(request => request.url.includes("/verify/")), false);
});

test("uses the verified session token when device trust is disabled", async () => {
    icloud.options.trustDevice = false;
    responses.splice(4, 1);
    await icloud.authenticate();
    await icloud.provideMfaCode("012345");
    assert.deepEqual(JSON.parse(requests[4].body), { dsWebAuthToken: "verified-token" });
    assert.equal(icloud.status, "Ready");
});

test("rejects a code before authentication", async () => {
    await assert.rejects(icloud.provideMfaCode("012345"), /Cannot provide MFA code/);
    assert.equal(requests.length, 0);
});

test("persists a session without the password and restores it without credentials", async () => {
    icloud.options.saveSession = true;
    await icloud.authenticate();
    await icloud.provideMfaCode("012345");
    const sessionFile = path.join(directory, ".session-" + Buffer.from("test@example.com").toString("base64url"));
    assert.deepEqual(JSON.parse(await readFile(sessionFile, "utf8")), {
        version: 1, username: "test@example.com", sessionToken: "trusted-token", trustToken: "trust-token"
    });
    assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);
    responses = [
        {
            path: "/setup/ws/1/accountLogin", method: "POST", status: 200,
            body: { dsInfo: { fullName: "Test User" }, webservices: {} },
            headers: { "set-cookie": "X-APPLE-WEBAUTH-TOKEN=renewed-cookie; Path=/; Secure", "X-Apple-Session-Token": "renewed-token" }
        },
        { path: "/setup/ws/1/requestWebAccessState", method: "POST", status: 200, body: {} }
    ];
    requests.length = 0;
    const restored = new iCloud({ dataDirectory: directory, saveSession: true, useKeychain: false, logger: "Silent" });
    await restored.authenticate();
    await restored.awaitReady;
    assert.equal(restored.status, "Ready");
    assert.equal(restored.options.username, "test@example.com");
    assert.equal(restored.options.password, undefined);
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[0].body), { dsWebAuthToken: "trusted-token", trustToken: "trust-token" });
    assert.match(requests[1].headers.Cookie, /renewed-cookie/);
    assert.equal(JSON.parse(await readFile(sessionFile, "utf8")).sessionToken, "renewed-token");
});

for (const status of [401, 403, 421, 200]) {
    test(`falls back to password authentication after session rejection HTTP ${status}`, async () => {
        icloud.options.saveSession = true;
        icloud.authStore.sessionToken = "expired-token";
        icloud.authStore.writeSession();
        responses.unshift({
            path: "/setup/ws/1/accountLogin", method: "POST", status,
            body: status === 200 ? { hsaChallengeRequired: true } : undefined
        });
        await icloud.authenticate();
        assert.equal(icloud.status, "MfaRequested");
        await icloud.provideMfaCode("012345");
        await icloud.awaitReady;
        assert.equal(icloud.status, "Ready");
        assert.equal(responses.length, 0);
    });
}

test("expired session retains the username and requires a password without reading the keychain", async () => {
    icloud.options.saveSession = true;
    icloud.authStore.sessionToken = "expired-token";
    icloud.authStore.writeSession();
    responses = [{ path: "/setup/ws/1/accountLogin", method: "POST", status: 401 }];
    const restored = new iCloud({ dataDirectory: directory, saveSession: true, useKeychain: false, logger: "Silent" });
    await assert.rejects(restored.authenticate(), /Password is required/);
    assert.equal(restored.options.username, "test@example.com");
    assert.equal(restored.authStore.sessionToken, undefined);
    assert.deepEqual(await readdir(directory), []);
    assert.equal(requests.length, 1);
});

for (const status of [429, 500]) {
    test(`preserves the session and does not sign in again on HTTP ${status}`, async () => {
        icloud.options.saveSession = true;
        icloud.authStore.sessionToken = "saved-token";
        icloud.authStore.writeSession();
        responses = [{ path: "/setup/ws/1/accountLogin", method: "POST", status }];
        await assert.rejects(icloud.authenticate(), new RegExp(String(status)));
        assert.equal(requests.length, 1);
        assert.equal((await readdir(directory)).length, 1);
    });
}

test("an HTML error page does not invalidate a saved session", async () => {
    icloud.options.saveSession = true;
    icloud.authStore.sessionToken = "saved-token";
    icloud.authStore.writeSession();
    responses = [{
        path: "/setup/ws/1/accountLogin", method: "POST", status: 403,
        headers: { "content-type": "text/html; charset=utf-8" }, rawBody: "<html>Forbidden</html>"
    }];
    await assert.rejects(icloud.authenticate(), /HTML .*HTTP 403/);
    assert.equal(requests.length, 1);
    assert.equal((await readdir(directory)).length, 1);
});

test("does not save sessions unless enabled", async () => {
    await icloud.authenticate();
    await icloud.provideMfaCode("012345");
    assert.equal((await readdir(directory)).some(name => name.startsWith(".session-")), false);
});

test("does not restore another account's session", async () => {
    icloud.options.saveSession = true;
    icloud.authStore.sessionToken = "saved-token";
    icloud.authStore.writeSession();
    const restored = new iCloud({ username: "other@example.com", dataDirectory: directory, logger: "Silent" });
    assert.equal(await restored.restoreSession(), false);
    assert.equal(restored.options.username, "other@example.com");
    assert.equal(requests.length, 0);
});

test("requires a username when more than one session is saved", async () => {
    icloud.options.saveSession = true;
    icloud.authStore.sessionToken = "saved-token";
    icloud.authStore.writeSession();
    icloud.options.username = "other@example.com";
    icloud.authStore.writeSession();
    const restored = new iCloud({ dataDirectory: directory, logger: "Silent" });
    await assert.rejects(restored.restoreSession(), /Multiple saved iCloud sessions/);
    assert.equal(requests.length, 0);
});

test("ignores malformed session files without logging their contents", async () => {
    const sessionFile = path.join(directory, ".session-" + Buffer.from("test@example.com").toString("base64url"));
    await writeFile(sessionFile, '{"sessionToken":"secret"');
    const logs = [];
    icloud.options.logger = (...args) => logs.push(args);
    assert.equal(await icloud.restoreSession(), false);
    assert.equal(JSON.stringify(logs).includes("secret"), false);
    assert.equal(requests.length, 0);
});

test("preserves cookie expiry dates containing commas", () => {
    const response = new Response(null);
    response.headers.append("set-cookie", "X-APPLE-DS-WEB-SESSION-TOKEN=token; Expires=Sun, 10 Jan 2027 17:38:51 GMT; Path=/; Secure");
    response.headers.append("set-cookie", "X-APPLE-WEBAUTH-HSA-TRUST=trust; Expires=Thu, 11 Mar 2027 17:38:50 GMT; Path=/; Secure");
    assert.equal(icloud.authStore.processCloudSetupResponse(response), true);
    assert.equal(icloud.authStore.icloudCookies.length, 2);
    assert.equal(icloud.authStore.icloudCookies[0].expires.toISOString(), "2027-01-10T17:38:51.000Z");
    assert.equal(icloud.authStore.icloudCookies[1].expires.toISOString(), "2027-03-11T17:38:50.000Z");
});
