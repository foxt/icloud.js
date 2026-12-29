import { randomUUID } from "crypto";
import EventEmitter from "events";
import fs from "fs";
import fetch from "node-fetch";
import os from "os";
import path from "path";
import { iCloudAuthenticationStore } from "./auth/authStore";
import { GSASRPAuthenticator } from "./auth/iCSRPAuthenticator.js";
import { AUTH_ENDPOINT, AUTH_HEADERS, DEFAULT_HEADERS, SETUP_ENDPOINT } from "./consts";
import { iCloudAccountDetailsService } from "./services/account";
import { iCloudCalendarService } from "./services/calendar";
import { iCloudDriveService } from "./services/drive";
import { iCloudFindMyService } from "./services/findMy";
import { iCloudPhotosService } from "./services/photos";
import { iCloudUbiquityService } from "./services/ubiquity";
import { iCloudContactsService } from "./services/contacts";
import { AccountInfo } from "./types";

export type { iCloudAuthenticationStore } from "./auth/authStore";
export type { AccountInfo } from "./types";
export const LogLevel = {
    Debug: 0,
    Info: 1,
    Warning: 2,
    Error: 3,

    Silent: Infinity
};

/**
 * These are the options that can be passed to the iCloud service constructor.
 */
export interface iCloudServiceSetupOptions {
    /**
     * The username of the iCloud account to log in to.
     * Can be provided now (at construction time) or later (on iCloudService#authenticate).
     */
    username?: string;
    /**
     * The password of the iCloud account to log in to.
     * Can be provided now (at construction time) or later (on iCloudService#authenticate).
     */
    password?: string;
    /**
     * Whether to save the credentials to the system's secret store.
     * (i.e. Keychain on macOS)
     */
    saveCredentials?: boolean;
    /** Persist session tokens and try them before password authentication. Defaults to false. */
    saveSession?: boolean;
    /** Look up missing credentials in the system keychain. Defaults to true. */
    useKeychain?: boolean;
    /**
     * Whether to store the trust-token to disk.
     * This allows future logins to be done without MFA.
     */
    trustDevice?: boolean;
    /**
     * The directory to store trust tokens and sessions in.
     * Defaults to the ~/.icloud directory.
     */
    dataDirectory?: string;

    /**
     * The authentication method to use.
     * Currently defaults to 'legacy', however this may change in the future.
     * @default "legacy"
     */
    authMethod?: "legacy" | "srp";


    /**
     * Log level to use. Alternatively pass in a function that will recieve all log messages instead of being forwarded to console
     * @default LogLevel.Debug
     */
    logger?: keyof typeof LogLevel | ((level: (typeof LogLevel)[keyof typeof LogLevel], ...args: any[]) => void);
}
/**
 * The state of the iCloudService.
 */
export const enum iCloudServiceStatus {
    // iCloudService#authenticate has not been called yet.
    NotStarted = "NotStarted",
    // Called after iCloudService#authenticate was called and local validation of the username & password was verified.
    Started = "Started",
    // The user needs to be prompted for the MFA code, which can be provided by calling iCloudService#provideMfaCode
    MfaRequested = "MfaRequested",
    //  The MFA code was successfully validated.
    Authenticated = "Authenticated",
    // Authentication has succeeded.
    Trusted = "Trusted",
    // The iCloudService is ready for use.
    Ready = "Ready",
    // The authentication failed.
    Error = "Error"
}


/**
 * Information about the account's storage usage.
 */
export interface iCloudStorageUsage {
    storageUsageByMedia: Array<{
      mediaKey: string
      displayLabel: string
      displayColor: string
      usageInBytes: number
    }>
    storageUsageInfo: {
      compStorageInBytes: number
      usedStorageInBytes: number
      totalStorageInBytes: number
      commerceStorageInBytes: number
    }
    quotaStatus: {
      overQuota: boolean
      haveMaxQuotaTier: boolean
      "almost-full": boolean
      paidQuota: boolean
    }
    familyStorageUsageInfo: {
      mediaKey: string
      displayLabel: string
      displayColor: string
      usageInBytes: number
      familyMembers: Array<{
        lastName: string
        dsid: number
        fullName: string
        firstName: string
        usageInBytes: number
        id: string
        appleId: string
      }>
    }
  }

function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The main iCloud service class
 * It serves as a central manager for logging in and exposes all other services.
 * @example ```ts
const icloud = new iCloud({
    username: "johnny.appleseed@icloud.com",
    password: "hunter2",
    saveCredentials: true,
    trustDevice: true
});
await icloud.authenticate();
console.log(icloud.status);
if (icloud.status === "MfaRequested") {
    await icloud.provideMfaCode("123456");
}
await icloud.awaitReady;
console.log(icloud.status);
console.log("Hello, " + icloud.accountInfo.dsInfo.fullName);
```
 */
export default class iCloudService extends EventEmitter {
    /**
     * The authentication store for this service instance.
     * Manages cookies & trust tokens.
     */
    authStore: iCloudAuthenticationStore;
    /**
     * The options for this service instance.
     */
    options: iCloudServiceSetupOptions;

    /**
     * The status of the iCloudService.
     */
    status: iCloudServiceStatus = iCloudServiceStatus.NotStarted;

    /*
     *  Has PCS (private/protected cloud service?) enabled.
     *  The check is implemented by checking if the `isDeviceConsentedForPCS` key is present in the `requestWebAccessState` object.
    */
    pcsEnabled?: boolean;
    /**
     * PCS access is granted.
     */
    pcsAccess?: boolean;
    /**
     * Has ICRS (iCloud Recovery Service) disabled.
     * This should only be true when iCloud Advanced Data Protection is enabled.
     */
    ICDRSDisabled?: boolean;

    accountInfo?: AccountInfo;

    /**
     * A promise that can be awaited that resolves when the iCloudService is ready.
     * Will reject if an error occurs during authentication.
     */
    awaitReady = new Promise((resolve, reject) => {
        this.on(iCloudServiceStatus.Ready, resolve);
        this.on(iCloudServiceStatus.Error, reject);
    });

    constructor(options: iCloudServiceSetupOptions) {
        super();
        this.options = options;
        if (!this.options.dataDirectory) this.options.dataDirectory = path.join(os.homedir(), ".icloud");
        this.authStore = new iCloudAuthenticationStore(this);
    }
    _log(level: number, ...args: any[]) {
        if (typeof this.options.logger === "function") {
            this.options.logger(level, ...args);
        } else {
            if (LogLevel[this.options.logger || "Debug"] > level) return;
            args.unshift("[icloud]");
            if (level === LogLevel.Debug) console.debug(...args);
            else if (level === LogLevel.Info) console.info(...args);
            else if (level === LogLevel.Warning) console.warn(...args);
            else if (level === LogLevel.Error) console.error(...args);
        }
    }

    private _setState(state: iCloudServiceStatus, ...args: any[]) {
        this._log(LogLevel.Debug, "State changed to:", state);
        this.status = state;

        this.emit(state, ...args);
    }

    /**
     * Authenticates to the iCloud service.
     * If a username is not passed to this function, it will use the one provided to the options object in the constructor, failing that, it will find the first result in the system's keychain matching https://idmsa.apple.com
     * The same applies to the password. If it is not provided to this function, the options object will be used, and then it will check the keychain for a keychain matching the email for idmsa.apple.com
     * @param username The username to use instead of the one provided in this iCloudService's options
     * @param password The password to use instead of the one provided in this iCloudService's options
     */
    async authenticate(username?: string, password?: string) {
        username = username || this.options.username;
        password = password || this.options.password;

        if (this.options.saveSession && await this.restoreSession(username)) return;
        username = username || this.options.username;

        if (!username && this.options.useKeychain !== false) {
            try {
                const saved = (await require("keytar").findCredentials("https://idmsa.apple.com"))[0];
                if (!saved) throw new Error("Username was not provided and could not be found in keychain");
                username = saved.account;
                this._log(LogLevel.Debug, "Username found in keychain:", username);
            } catch (e) {
                throw new Error("Username was not provided, and unable to use Keytar to find saved credentials" + e.toString());
            }
        }
        if (!username) throw new Error("Username is required; no valid saved session is available");
        if (typeof username !== "string") throw new TypeError("Username must be a string");
        this.options.username = username;
        if (!password && this.options.useKeychain !== false) {
            try {
                password = await require("keytar").findPassword("https://idmsa.apple.com", username);
            } catch (e) {
                throw new Error("Password was not provided, and unable to use Keytar to find saved credentials" + e.toString());
            }
        }
        if (!password) throw new Error("Password is required; no valid saved session is available");
        if (typeof password !== "string") throw new TypeError("Password must be a string");
        // hide password from console.log
        Object.defineProperty(this.options, "password", {
            enumerable: false, // hide it from for..in
            configurable: true,
            writable: true,
            value: password
        });
        if (!username) throw new Error("Username is required");
        if (!password) throw new Error("Password is required");


        if (!fs.existsSync(this.options.dataDirectory)) fs.mkdirSync(this.options.dataDirectory);
        this.authStore.loadTrustToken(this.options.username);



        this._setState(iCloudServiceStatus.Started);
        try {
            // Apple requires the same frame ID throughout sign-in and MFA.
            const frameId = "auth-" + randomUUID();
            const headers = this.authStore.authHeaders = {
                ...AUTH_HEADERS,
                "X-Apple-Frame-Id": frameId,
                "X-Apple-OAuth-State": frameId
            };
            let authEndpoint = "signin";
            let authData = {
                accountName: this.options.username,
                trustTokens: this.authStore.trustToken ? [this.authStore.trustToken] : [],
                rememberMe: this.options.saveSession || this.options.saveCredentials
            } as any;
            if (this.options.authMethod === "srp") {
                const authenticator = new GSASRPAuthenticator(username);
                const initData = await authenticator.getInit();
                const response = await fetch(AUTH_ENDPOINT + "signin/init", {
                    headers, method: "POST", body: JSON.stringify(initData)
                });
                if (!response.ok) throw new Error(`Apple sign-in initialization failed (HTTP ${response.status})`);
                const initResponse = await response.json().catch(error => {
                    if (error.type !== "invalid-json") throw error;
                    throw new Error(`Apple sign-in expected JSON (HTTP ${response.status}, ${response.headers.get("content-type") || "unknown content type"})`);
                });
                authData = {
                    ...authData,
                    ...(await authenticator.getComplete(password, initResponse))
                };
                authEndpoint = "signin/complete";
            } else {
                authData.password = this.options.password;
            }

            const authResponse = await fetch(AUTH_ENDPOINT + authEndpoint + "?isRememberMeEnabled=true", { headers, method: "POST", body: JSON.stringify(authData) });
            if (authResponse.status == 200) {
                if (this.authStore.processAuthSecrets(authResponse)) {
                    this._setState(iCloudServiceStatus.Trusted);
                    await this._getiCloudCookies();
                } else {
                    throw new Error("Unable to process auth response!");
                }
            } else if (authResponse.status == 409) {
                if (this.authStore.processAuthSecrets(authResponse)) {
                    // Sign-in no longer automatically pushes a code to trusted devices.
                    const mfaResponse = await fetch(
                        AUTH_ENDPOINT + "verify/trusteddevice/securitycode",
                        { headers: this.authStore.getMfaHeaders(), method: "PUT" }
                    );
                    if (!mfaResponse.ok)
                        throw new Error("Unable to request MFA code (HTTP " + mfaResponse.status + ")");
                    this.authStore.processAuthSecrets(mfaResponse);
                    this._setState(iCloudServiceStatus.MfaRequested);
                } else {
                    throw new Error("Unable to process auth response!");
                }
            } else {
                if (authResponse.status == 401)
                    throw new Error("Apple sign-in failed (HTTP 401). Check your username and password.");

                throw new Error(`Apple sign-in failed (HTTP ${authResponse.status})`);
            }
        } catch (e) {
            this._setState(iCloudServiceStatus.Error, e);
            throw e;
        }
    }

    /**
     * Attempts session-only authentication, without looking up or using a password.
     * Returns false when no usable session exists. Network/server errors are propagated.
     */
    async restoreSession(username = this.options.username): Promise<boolean> {
        if (!this.authStore.loadSession(username)) return false;
        if (await this._getiCloudCookies(true)) return true;

        const sessionFile = path.join(this.options.dataDirectory, ".session-" + Buffer.from(this.options.username.toLowerCase()).toString("base64url"));
        fs.rmSync(sessionFile, { force: true });
        this.authStore.sessionToken = undefined;
        this.authStore.icloudCookies = [];
        this.accountInfo = undefined;
        this._setState(iCloudServiceStatus.NotStarted);
        this._log(LogLevel.Info, "Saved iCloud session expired or was rejected; sign in again");
        return false;
    }

    /**
     * Call this to provide the MFA code that was sent to the user's devices.
     * @param code The six digit MFA code.
     */
    async provideMfaCode(code: string) {
        if (typeof (code as any) !== "string") throw new TypeError("provideMfaCode(code: string): 'code' was " + code.toString());
        code = code.replace(/\D/g, "");
        if (code.length !== 6) this._log(LogLevel.Warning, "Provided MFA wasn't 6-digits!");

        if (!this.authStore.validateAuthSecrets())
            throw new Error("Cannot provide MFA code without calling authenticate first!");

        const authData = { securityCode: { code } };
        const authResponse = await fetch(
            AUTH_ENDPOINT + "verify/trusteddevice/securitycode",
            { headers: this.authStore.getMfaHeaders(), method: "POST", body: JSON.stringify(authData) }
        );
        // Apple sometimes returns 409 even when the code is accepted. Require
        // explicit confirmation and a new session token before trusting it.
        let accepted = authResponse.status === 200 || authResponse.status === 204;
        if (authResponse.status === 409) {
            const result = await authResponse.json().catch(() => null);
            accepted = result?.securityCode?.valid === true && !!authResponse.headers.get("X-Apple-Session-Token");
        }
        if (accepted) {
            this.authStore.processAuthSecrets(authResponse);
            this._setState(iCloudServiceStatus.Authenticated);
            if (this.options.trustDevice) await this._getTrustToken();
            await this._getiCloudCookies();
        } else {
            throw new Error("Unable to verify MFA code (HTTP " + authResponse.status + ")");
        }
    }

    private async _getTrustToken() {
        if (!this.authStore.validateAuthSecrets())
            throw new Error("Cannot get auth token without calling authenticate first!");

        this._log(LogLevel.Warning, "Trusting device");
        const authResponse = await fetch(
            AUTH_ENDPOINT + "2sv/trust",
            { headers: this.authStore.getMfaHeaders() }
        );
        if (this.authStore.processAccountTokens(this.options.username, authResponse))
            this._setState(iCloudServiceStatus.Trusted);
        else
            this._log(LogLevel.Error, "Unable to trust device!");
    }


    private async _getiCloudCookies(restoringSession = false): Promise<boolean> {
        try {
            const data = {
                dsWebAuthToken: this.authStore.sessionToken,
                trustToken: this.authStore.trustToken
            };
            const response = await fetch(SETUP_ENDPOINT, { headers: DEFAULT_HEADERS, method: "POST", body: JSON.stringify(data) });
            if (response.headers.get("content-type")?.toLowerCase().startsWith("text/html"))
                throw new Error(`iCloud account login returned HTML (HTTP ${response.status})`);
            if (restoringSession && [401, 403, 421].includes(response.status)) return false;
            if (response.status == 200) {
                const accountInfo = await response.json();
                if (accountInfo.hsaChallengeRequired) {
                    if (restoringSession) return false;
                    throw new Error("iCloud requires MFA before this session can be used");
                }
                if (!accountInfo.dsInfo || !accountInfo.webservices) throw new Error("Invalid iCloud account response");
                if (this.authStore.processCloudSetupResponse(response)) {
                    this.accountInfo = accountInfo;
                    this.authStore.sessionToken = response.headers.get("X-Apple-Session-Token") || this.authStore.sessionToken;
                    this.authStore.trustToken = response.headers.get("X-Apple-TwoSV-Trust-Token") || this.authStore.trustToken;

                    try {
                        await this.checkPCS();
                    } catch (e) {
                        this._log(LogLevel.Warning, "Could not get PCS state:", e);
                    }


                    this.authStore.writeSession();
                    this._setState(iCloudServiceStatus.Ready);
                    try {
                        if (!restoringSession && this.options.saveCredentials) await require("keytar").setPassword("https://idmsa.apple.com", this.options.username, this.options.password);
                    } catch (e) {
                        this._log(LogLevel.Warning, "Unable to save account credentials:", e);
                    }
                    return true;
                } else {
                    throw new Error("Unable to process cloud setup response!");
                }
            } else {
                throw new Error("Invalid status code: " + response.status);
            }
        } catch (e) {
            this._setState(iCloudServiceStatus.Error, e);
            throw e;
        }
    }


    /**
     * Updates the PCS state (iCloudService.pcsEnabled, iCloudService.pcsAccess, iCloudService.ICDRSDisabled).
     */
    async checkPCS() {
        const pcsTest = await fetch("https://setup.icloud.com/setup/ws/1/requestWebAccessState", { headers: this.authStore.getHeaders(), method: "POST" });
        if (pcsTest.status == 200) {
            const j = await pcsTest.json();
            this.pcsEnabled = typeof j.isDeviceConsentedForPCS == "boolean";
            this.pcsAccess = this.pcsEnabled ? j.isDeviceConsentedForPCS : true;
            this.ICDRSDisabled = j.isICDRSDisabled || false;
        } else {
            throw new Error("checkPCS: response code " + pcsTest.status);
        }
    }

    /**
     * Requests PCS access to a specific service. Required to call before accessing any PCS protected services when iCloud Advanced Data Protection is enabled.
     * @remarks Should only be called when iCloudService.ICDRSDisabled is `false`, however this function will check for you, and immediately return as it's not required..
     * @experimental
     * @param appName The service name to request access to.
     */
    async requestServiceAccess(appName: "iclouddrive") {
        await this.checkPCS();
        if (!this.ICDRSDisabled) {
            this._log(LogLevel.Warning, "requestServiceAccess: ICRS is not disabled.");
            return true;
        }
        if (!this.pcsAccess) {
            const requestPcs = await fetch("https://setup.icloud.com/setup/ws/1/enableDeviceConsentForPCS", { headers: this.authStore.getHeaders(), method: "POST" });
            const requestPcsJson = await requestPcs.json();
            if (!requestPcsJson.isDeviceConsentNotificationSent)
                throw new Error("Unable to request PCS access!");
        }
        while (!this.pcsAccess) {
            await sleep(5000);
            await this.checkPCS();
        }
        let pcsRequest = await fetch("https://setup.icloud.com/setup/ws/1/requestPCS", { headers: this.authStore.getHeaders(), method: "POST", body: JSON.stringify({ appName, derivedFromUserAction: true }) });
        let pcsJson = await pcsRequest.json();
        while (true) {
            if (pcsJson.status == "success") {
                break;
            } else {
                switch (pcsJson.message) {
                case "Requested the device to upload cookies.":
                case "Cookies not available yet on server.":
                    await sleep(5000);
                    break;
                default:
                    this._log(LogLevel.Error, "unknown PCS request state", pcsJson);
                }
                pcsRequest = await fetch("https://setup.icloud.com/setup/ws/1/requestPCS", { headers: this.authStore.getHeaders(), method: "POST", body: JSON.stringify({ appName, derivedFromUserAction: false }) });
                pcsJson = await pcsRequest.json();
            }
        }
        this.authStore.addCookies(pcsRequest.headers.raw()["set-cookie"]);

        return true;
    }







    private _serviceCache: {[key: string]: any} = {};
    /**
     * A mapping of service names to their classes.
     * This is used by {@link iCloudService.getService} to return the correct service class.
     * @remarks You should **not** use this to instantiate services, use {@link iCloudService.getService} instead.
     * @see {@link iCloudService.getService}
     */
    serviceConstructors: {[key: string]: any} = {
        account: iCloudAccountDetailsService,
        findme: iCloudFindMyService,
        ubiquity: iCloudUbiquityService,
        drivews: iCloudDriveService,
        calendar: iCloudCalendarService,
        photos: iCloudPhotosService,
        contacts: iCloudContactsService
    };

    // Returns an instance of the 'account' (Account Details) service.
    getService(service: "account"): iCloudAccountDetailsService;
    // Returns an instance of the 'findme' (Find My) service.
    getService(service: "findme"): iCloudFindMyService;
    /**
     * Returns an instance of the 'ubiquity' (Legacy iCloud Documents) service.
     * @deprecated
     */
    getService(service: "ubiquity"): iCloudUbiquityService;
    // Returns an instance of the 'drivews' (iCloud Drive) service.
    getService(service: "drivews"): iCloudDriveService
    // Returns an instance of the 'calendar' (iCloud Calendar) service.
    getService(service: "calendar"): iCloudCalendarService
    // Returns an instance of the 'photos' (iCloud Photos) service.
    getService(service: "photos"): iCloudPhotosService
    // Returns an instance of the 'contacts' (iCloud Contacts) service.
    getService(service: "contacts"): iCloudContactsService
    /**
     * Returns an instance of the specified service. Results are cached, so subsequent calls will return the same instance.
     * @param service The service name to return an instance of. Must be one of the keys in {@link iCloudService.serviceConstructors}.
     * @returns {iCloudService}
     */
    getService(service:string) {
        if (!this.serviceConstructors[service]) throw new TypeError(`getService(service: string): 'service' was ${service.toString()}, must be one of ${Object.keys(this.serviceConstructors).join(", ")}`);
        if (service === "photos")
            this._serviceCache[service] = new this.serviceConstructors[service](this, this.accountInfo.webservices.ckdatabasews.url);

        if (!this._serviceCache[service])
            this._serviceCache[service] = new this.serviceConstructors[service](this, this.accountInfo.webservices[service].url);

        return this._serviceCache[service];
    }


    private _storage;
    /**
     * Gets the storage usage data for the account.
     * @param refresh Force a refresh of the storage usage data.
     * @returns {Promise<iCloudStorageUsage>} The storage usage data.
     */
    async getStorageUsage(refresh = false): Promise<iCloudStorageUsage> {
        if (!refresh && this._storage) return this._storage;
        const response = await fetch("https://setup.icloud.com/setup/ws/1/storageUsageInfo", { headers: this.authStore.getHeaders() });
        const json = await response.json();
        this._storage = json;
        return this._storage;
    }
}
