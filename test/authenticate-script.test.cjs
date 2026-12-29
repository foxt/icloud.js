const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

const script = fs.readFileSync(require.resolve("./authenticate.js"), "utf8");

for (const scenario of [
    { name: "uses environment credentials without prompting", env: { ICLOUD_USERNAME: "env@example.com", ICLOUD_PASSWORD: "env-password" }, interactive: true, prompts: [], login: ["env@example.com", "env-password"] },
    { name: "prompts for empty environment credentials and MFA interactively", env: { ICLOUD_USERNAME: "", ICLOUD_PASSWORD: "" }, interactive: true, mfa: true, prompts: ["Username", "Password", "MFA Code"], login: ["prompt@example.com", "prompt-password"] },
    { name: "prompts only for a missing password", env: { ICLOUD_USERNAME: "env@example.com", ICLOUD_PASSWORD: "" }, interactive: true, prompts: ["Password"], login: ["env@example.com", "prompt-password"] },
    { name: "uses a remembered username after session expiry", env: {}, rememberedUsername: "saved@example.com", interactive: true, prompts: ["Password"], login: ["saved@example.com", "prompt-password"] },
    { name: "resumes a saved session headlessly without credentials", env: {}, restored: true, prompts: [] },
    { name: "authenticates headlessly with environment credentials", env: { ICLOUD_USERNAME: "env@example.com", ICLOUD_PASSWORD: "env-password" }, prompts: [], login: ["env@example.com", "env-password"] },
    { name: "exits headlessly when the username is missing", env: { ICLOUD_USERNAME: "", ICLOUD_PASSWORD: "" }, prompts: [], error: /Set ICLOUD_USERNAME/ },
    { name: "exits headlessly when the password is missing", env: { ICLOUD_USERNAME: "env@example.com", ICLOUD_PASSWORD: "" }, prompts: [], error: /Set ICLOUD_PASSWORD/ },
    { name: "exits headlessly when MFA is required", env: { ICLOUD_USERNAME: "env@example.com", ICLOUD_PASSWORD: "env-password" }, mfa: true, prompts: [], login: ["env@example.com", "env-password"], error: /2FA required/ },
]) {
    test(scenario.name, async () => {
        const prompts = [];
        const errors = [];
        let login;
        let replStarted = false;
        const testModule = { exports: {} };
        const testProcess = { env: scenario.env, stdin: { isTTY: scenario.interactive } };
        const testRequire = name => {
            if (name === "../build/index.js") return { default: class {
                constructor(options) {
                    this.options = options;
                    this.awaitReady = Promise.resolve();
                    this.accountInfo = { dsInfo: { fullName: "Test User" } };
                }
                async restoreSession() {
                    if (scenario.rememberedUsername) this.options.username = scenario.rememberedUsername;
                    return !!scenario.restored;
                }
                async authenticate(username, password) {
                    login = [username, password];
                    this.status = scenario.mfa ? "MfaRequested" : "Ready";
                }
                async provideMfaCode(code) {
                    assert.equal(code, "123456");
                }
            } };
            if (name === "input") return {
                text: async label => {
                    prompts.push(label);
                    return label === "Username" ? "prompt@example.com" : "123456";
                },
                password: async label => {
                    prompts.push(label);
                    return "prompt-password";
                },
            };
            if (name === "node:repl") return { start: () => { replStarted = true; return { context: {} }; } };
            throw new Error(`Unexpected require: ${name}`);
        };
        testRequire.main = testModule;
        vm.runInNewContext(script, {
            require: testRequire,
            module: testModule,
            process: testProcess,
            console: { log() {}, error: message => errors.push(message) },
        });
        if (scenario.error) {
            await assert.rejects(testModule.exports, scenario.error);
            assert.equal(testProcess.exitCode, 1);
            assert.match(errors[0], scenario.error);
        } else {
            await testModule.exports;
            assert.equal(testProcess.exitCode, undefined);
        }
        assert.deepEqual(prompts, scenario.prompts);
        assert.deepEqual(login, scenario.login);
        assert.equal(replStarted, !!scenario.interactive && !scenario.error);
    });
}
