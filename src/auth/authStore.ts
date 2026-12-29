import fs from "fs";
import { randomUUID } from "crypto";
import { Response } from "node-fetch";
import path from "path";
import { Cookie } from "tough-cookie";
import type iCloudService from "..";
import { AUTH_HEADERS, DEFAULT_HEADERS } from "../consts";
import { LogLevel } from "../index.js";

export class iCloudAuthenticationStore {
    /**
     * The options provided to the iCloudService that owns this AuthenticationStore
     */
    options: iCloudService["options"];
    _log: iCloudService["_log"];
    /**
     * The exact file path to the base file name of the trust token file.
     * @default "~/.icloud/.trust-token"
     * @remarks The actual file name will be tknFile + "-" + base64(lowercase(username))
     */
    tknFile: string;


    authHeaders: Record<string, string> = AUTH_HEADERS;
    trustToken?: string;
    sessionId?: string;
    sessionToken?: string;
    scnt?: string;
    aasp?: string;
    icloudCookies: Cookie[];

    constructor(service: iCloudService) {
        this.options = service.options;
        this._log = service._log.bind(service);
        this.tknFile = path.format({ dir: this.options.dataDirectory, base: ".trust-token" });


        Object.defineProperty(this, "trustToken", { enumerable: false });
        Object.defineProperty(this, "sessionId", { enumerable: false });
        Object.defineProperty(this, "sessionToken", { enumerable: false });
        Object.defineProperty(this, "scnt", { enumerable: false });
        Object.defineProperty(this, "aasp", { enumerable: false });
        Object.defineProperty(this, "icloudCookies", { enumerable: false });
    }

    /** Loads the saved session for an account, or the only saved account in this directory. */
    loadSession(account?: string) {
        let sessionFile: string;
        try {
            if (account) {
                sessionFile = ".session-" + Buffer.from(account.toLowerCase()).toString("base64url");
            } else {
                const files = fs.readdirSync(this.options.dataDirectory).filter(name => name.startsWith(".session-"));
                if (!files.length) return false;
                if (files.length > 1) throw new Error("Multiple saved iCloud sessions; specify a username");
                sessionFile = files[0];
            }
            const session = JSON.parse(fs.readFileSync(path.join(this.options.dataDirectory, sessionFile), "utf8"));
            if (session?.version !== 1 || typeof session.username !== "string" || !session.username ||
                typeof session.sessionToken !== "string" || !session.sessionToken ||
                (session.trustToken !== undefined && typeof session.trustToken !== "string") ||
                sessionFile !== ".session-" + Buffer.from(session.username.toLowerCase()).toString("base64url")) {
                this._log(LogLevel.Warning, "Ignoring invalid saved iCloud session");
                return false;
            }
            this.options.username = session.username;
            this.sessionToken = session.sessionToken;
            this.trustToken = session.trustToken;
            return true;
        } catch (e) {
            if (e.code === "ENOENT") return false;
            if (e instanceof SyntaxError) {
                this._log(LogLevel.Warning, "Ignoring unreadable saved iCloud session");
                return false;
            }
            throw e;
        }
    }

    /** Saves tokens only. The session token can be exchanged for fresh service cookies. */
    writeSession() {
        if (!this.options.saveSession || !this.options.username || !this.sessionToken) return;
        fs.mkdirSync(this.options.dataDirectory, { recursive: true, mode: 0o700 });
        const sessionFile = path.join(this.options.dataDirectory, ".session-" + Buffer.from(this.options.username.toLowerCase()).toString("base64url"));
        const temporaryFile = path.join(this.options.dataDirectory, ".tmp-session." + randomUUID());
        try {
            fs.writeFileSync(temporaryFile, JSON.stringify({
                version: 1,
                username: this.options.username,
                sessionToken: this.sessionToken,
                trustToken: this.trustToken
            }), { mode: 0o600, flag: "wx" });
            fs.renameSync(temporaryFile, sessionFile);
        } finally {
            fs.rmSync(temporaryFile, { force: true });
        }
    }

    /**
     * Loads a trust token from disk
     * @param account The account to load the trust token for
     */
    loadTrustToken(account: string) {
        try {
            this.trustToken = fs.readFileSync(this.tknFile + "-" + Buffer.from(account.toLowerCase()).toString("base64"), "utf8");
        } catch (e) {
            this._log(LogLevel.Error, "Unable to load trust token:", e.toString());
        }
    }
    /**
     * Writes a trust token to disk
     * @param account The account to write the trust token for
     */
    writeTrustToken(account: string) {
        try {
            if (!fs.existsSync(this.options.dataDirectory)) fs.mkdirSync(this.options.dataDirectory);
            require("fs").writeFileSync(this.tknFile + "-" + Buffer.from(account.toLowerCase()).toString("base64"), this.trustToken);
        } catch (e) {
            this._log(LogLevel.Warning, "Unable to write trust token:", e.toString());
        }
    }


    /**
     * Processes an iCloud sign in or MFA response, retaining omitted secrets.
     * Sets this authenticationStore's sessionId, sessionToken, scnt, and aasp properties.
     * @param authResponse The response from the sign in request
     * @returns {boolean} True if the secrets are all present, false otherwise.
     */
    processAuthSecrets(authResponse: Response) {
        try {
            this.sessionId = authResponse.headers.get("X-Apple-ID-Session-Id") || this.sessionId;
            this.sessionToken = authResponse.headers.get("X-Apple-Session-Token") || this.sessionToken;
            this.scnt = authResponse.headers.get("scnt") || this.scnt;

            for (const header of authResponse.headers.raw()["set-cookie"] || []) {
                const cookie = Cookie.parse(header);
                if (cookie?.key === "aasp") this.aasp = cookie.value;
            }
            return this.validateAuthSecrets();
        } catch (e) {
            this._log(LogLevel.Warning, "Unable to process auth secrets:", e.toString());
            return false;
        }
    }
    /**
     * Parses cookies from a response and adds them to the authenticationStore's icloudCookies property.
     * @param cloudSetupResponse The response from the iCloud setup request
     * @returns {boolean} True if cookies were found, false otherwise.
     */
    processCloudSetupResponse(cloudSetupResponse: Response) {
        this.icloudCookies = (cloudSetupResponse.headers.raw()["set-cookie"] || [])
            .map((v) => Cookie.parse(v))
            .filter((v) => !!v);
        return !!this.icloudCookies.length;
    }
    /**
     * Sets this authenticationStore's trustToken and sessionToken properties.
     * Also writes the trust token to disk.
     * @param account Username of the account
     * @param trustResponse Response to the 2sv/trust request.
     * @returns
     */
    processAccountTokens(account:string, trustResponse: Response) {
        this.sessionToken = trustResponse.headers.get("x-apple-session-token");
        this.trustToken = trustResponse.headers.get("x-apple-twosv-trust-token");
        this.writeTrustToken(account);
        return this.validateAccountTokens();
    }
    /**
     * Parses a list of cookies and adds them to the authenticationStore's icloudCookies property.
     * @param cookies A list of cookies to add in the format of a Set-Cookie header.
     */
    addCookies(cookies: string[]) {
        cookies.map((v) => Cookie.parse(v)).forEach((v) => this.icloudCookies.push(v));
    }

    // Gets the headers required for a MFA request
    getMfaHeaders() {
        return { ...this.authHeaders, scnt: this.scnt, "X-Apple-ID-Session-Id": this.sessionId, Cookie: "aasp=" + this.aasp };
    }
    // Gets the authentication headers required for a request.
    getHeaders() {
        return { ...DEFAULT_HEADERS, Cookie: this.icloudCookies.filter((a) => a.value).map((cookie) => cookie.cookieString()).join("; ") };
    }

    // Returns true if sessionToken and trustToken are present.
    validateAccountTokens() {
        return this.sessionToken && this.trustToken;
    }
    // Returns true if aasp, scnt and sessionId are present.
    validateAuthSecrets() {
        return this.aasp && this.scnt && this.sessionId;
    }
}
