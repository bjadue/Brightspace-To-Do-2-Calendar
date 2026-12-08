import { initializeExport } from "./exporting.js";

const DATABASE_NAME = "assignmentList";
const DATABASE_VERSION = 3;
const ASSIGNMENTS_STORE = "assignments";
const LEGACY_STORAGE_KEY = "cachedAssignments";
const AUTOMATIC_EXPORT_STORAGE_KEY = "automaticExportSettings";

let databasePromise;
let migrationPromise;
let automaticExportQueue = Promise.resolve();
console.log("Service worker started.");

const MICROSOFT_CLIENT_ID = "530a6006-a467-4100-b55e-f443670873f8";
const MICROSOFT_AUTH_STORAGE_KEY = "microsoftAuth";
const MICROSOFT_AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const MICROSOFT_SCOPES = "offline_access https://graph.microsoft.com/Tasks.ReadWrite";

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        console.log("Requested IndexedDB");
        request.onupgradeneeded = () => {
            console.log("Data store does not exist or is outdated, rebuild.");
            const db = request.result;
            if (!db.objectStoreNames.contains(ASSIGNMENTS_STORE)) {
                db.createObjectStore(ASSIGNMENTS_STORE, { keyPath: "id" });
            }
        };

        request.onsuccess = () => {
            console.log("DB good.");
            const db = request.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };

        request.onerror = () => {
            reject(request.error || new Error("Could not open the assignments database."));
        };
        request.onblocked = () => {
            reject(new Error("The assignments database upgrade is blocked by another open connection."));
        };
    });
}

function getLegacyAssignments() {
    return new Promise((resolve, reject) => {
        chrome.storage.local.get(LEGACY_STORAGE_KEY, (result) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve(result[LEGACY_STORAGE_KEY]);
        });
    });
}

function removeLegacyAssignments() {
    return new Promise((resolve, reject) => {
        chrome.storage.local.remove(LEGACY_STORAGE_KEY, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve();
        });
    });
}

function normalizeAssignments(items, baseUrl) {
    if (!Array.isArray(items)) {
        throw new Error("Assignments must be provided as an array.");
    }

    return items.map((item, index) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error(`Assignment at position ${index} is not a valid object.`);
        }

        const assLink = typeof item.assLink === "string" && item.assLink.trim()
            ? item.assLink.trim()
            : null;
        let id = null;

        if (assLink) {
            let urlForId = assLink;
            try {
                urlForId = baseUrl ? new URL(assLink, baseUrl).href : new URL(assLink).href;
            } catch {
                // Try extracting an ID from the original link if URL parsing fails.
            }
            id = urlForId.match(/(\d+)(?!.*\d)/)?.[1] || null;
        }

        if (!id) {
            id = `generated:${encodeURIComponent(JSON.stringify([
                item.courName || "",
                item.name || "",
                item.dueDate || "",
                index
            ]))}`;
        }

        return {
            ...item,
            id,
            assLink,
            assDesc: item.assDesc ?? null
        };
    });
}

function getAllAssignments(db) {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(ASSIGNMENTS_STORE, "readonly");
        const request = transaction.objectStore(ASSIGNMENTS_STORE).getAll();
        let assignments;

        request.onsuccess = () => {
            assignments = request.result;
        };
        transaction.oncomplete = () => resolve(assignments);
        transaction.onerror = () => {
            reject(transaction.error || new Error("Could not read assignments."));
        };
        transaction.onabort = () => {
            reject(transaction.error || new Error("Reading assignments was aborted."));
        };
    });
}

function getAssignmentMatchKey(assignment) {
    const name = typeof assignment.name === "string" ? assignment.name.trim().toLowerCase() : "";
    if (!name || name === "unknown") {
        return null;
    }

    return JSON.stringify([
        name,
        typeof assignment.courName === "string" ? assignment.courName.trim().toLowerCase() : "",
        typeof assignment.dueDate === "string" ? assignment.dueDate.trim().toLowerCase() : ""
    ]);
}

function reconcileAssignments(existingAssignments, assignments) {
    const existingByIdentity = new Map();
    existingAssignments.forEach((assignment) => {
        const key = getAssignmentMatchKey(assignment);
        if (key && !existingByIdentity.has(key)) {
            existingByIdentity.set(key, assignment);
        }
    });

    return assignments.map((assignment) => {
        const existingAssignment = existingByIdentity.get(getAssignmentMatchKey(assignment));
        if (!existingAssignment) {
            return assignment;
        }

        if (assignment.assLink) {
            return assignment;
        }

        if (existingAssignment.assLink) {
            return {
                ...assignment,
                id: existingAssignment.id,
                assLink: existingAssignment.assLink
            };
        }

        return assignment;
    });
}

function replaceAssignments(db, assignments) {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(ASSIGNMENTS_STORE, "readwrite");
        const store = transaction.objectStore(ASSIGNMENTS_STORE);
        const request = store.getAll();

        request.onsuccess = () => {
            const reconciledAssignments = reconcileAssignments(request.result, assignments);
            store.clear();
            reconciledAssignments.forEach((assignment) => store.put(assignment));
        };

        transaction.oncomplete = resolve;
        transaction.onerror = () => {
            reject(transaction.error || new Error("Could not save assignments."));
        };
        transaction.onabort = () => {
            reject(transaction.error || new Error("Saving assignments was aborted."));
        };
    });
}

async function migrateLegacyAssignments(db) {
    const storedAssignments = await getAllAssignments(db);
    if (storedAssignments.length > 0) {
        return;
    }

    const legacyAssignments = await getLegacyAssignments();
    if (legacyAssignments === undefined) {
        return;
    }

    const normalizedAssignments = normalizeAssignments(legacyAssignments);
    await replaceAssignments(db, normalizedAssignments);
    await removeLegacyAssignments();
}

async function getReadyDatabase() {
    if (!databasePromise) {
        databasePromise = openDatabase();
    }

    const db = await databasePromise;
    if (!migrationPromise) {
        migrationPromise = migrateLegacyAssignments(db).catch((error) => {
            migrationPromise = null;
            throw error;
        });
    }
    await migrationPromise;
    return db;
}

function getAutomaticExportSettings() {
    return new Promise((resolve, reject) => {
        chrome.storage.local.get(AUTOMATIC_EXPORT_STORAGE_KEY, (result) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve(result[AUTOMATIC_EXPORT_STORAGE_KEY]);
        });
    });
}

async function exportAutomatically(assignments) {
    const settings = await getAutomaticExportSettings();
    if (settings?.enabled !== true || !Array.isArray(assignments) || assignments.length === 0) {
        return;
    }

    const targets = [
        { provider: "google", settings: settings.google },
        { provider: "microsoft", settings: settings.microsoft }
    ];
    for (const { provider, settings: target } of targets) {
        if (target?.enabled !== true) continue;
        if (typeof target.listName !== "string" || !target.listName.trim()) {
            console.warn(`Automatic ${provider} export is enabled, but its task list name is empty.`);
            continue;
        }

        try {
            await initializeExport(provider, assignments, target.listName, { notify: false });
        } catch (error) {
            console.error(`Automatic ${provider} export failed:`, error);
        }
    }
}

function queueAutomaticExport(assignments) {
    automaticExportQueue = automaticExportQueue
        .catch((error) => console.error("Previous automatic export failed:", error))
        .then(() => exportAutomatically(assignments));
    return automaticExportQueue;
}

// from here, dealing with MS login
function setMicrosoftAuthCache(auth) {
    return new Promise((resolve, reject) => {
        chrome.storage.local.set({ [MICROSOFT_AUTH_STORAGE_KEY]: auth }, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve();
        });
    });
}

function clearMicrosoftAuthCache() {
    return new Promise((resolve, reject) => {
        chrome.storage.local.remove(MICROSOFT_AUTH_STORAGE_KEY, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve();
        });
    });
}

function createRandomBase64Url(byteLength) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
    let binary = "";
    bytes.forEach((byte) => {
        binary += String.fromCharCode(byte);
    });
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createCodeChallenge(verifier) {
    const data = new TextEncoder().encode(verifier);
    const digest = await crypto.subtle.digest("SHA-256", data);
    let binary = "";
    new Uint8Array(digest).forEach((byte) => {
        binary += String.fromCharCode(byte);
    });
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function launchMicrosoftAuthFlow(url) {
    return new Promise((resolve, reject) => {
        chrome.identity.launchWebAuthFlow({ url, interactive: true }, (responseUrl) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            if (!responseUrl) {
                reject(new Error("Microsoft sign-in did not return a redirect URL."));
                return;
            }
            resolve(responseUrl);
        });
    });
}

async function requestMicrosoftToken(parameters) {
    const response = await fetch(`${MICROSOFT_AUTHORITY}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(parameters)
    });
    const responseText = await response.text();
    let data;

    try {
        data = JSON.parse(responseText);
    } catch {
        throw new Error(
            `Microsoft sign-in returned an invalid response (${response.status}): ${responseText || response.statusText}`
        );
    }

    if (!response.ok) {
        throw new Error(data.error_description || `Microsoft sign-in returned ${response.status}.`);
    }
    if (!data.access_token) {
        throw new Error("Microsoft sign-in did not return an access token.");
    }
    return data;
}

async function connectMicrosoft() {
    const redirectUri = chrome.identity.getRedirectURL();
    const state = createRandomBase64Url(32);
    const verifier = createRandomBase64Url(64);
    const challenge = await createCodeChallenge(verifier);
    const authorizationUrl = new URL(`${MICROSOFT_AUTHORITY}/authorize`);
    authorizationUrl.search = new URLSearchParams({
        client_id: MICROSOFT_CLIENT_ID,
        response_type: "code",
        response_mode: "query",
        redirect_uri: redirectUri,
        scope: MICROSOFT_SCOPES,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        prompt: "select_account"
    }).toString();

    const responseUrl = new URL(await launchMicrosoftAuthFlow(authorizationUrl.toString()));
    const expectedRedirect = new URL(redirectUri);
    if (responseUrl.origin !== expectedRedirect.origin || responseUrl.pathname !== expectedRedirect.pathname) {
        throw new Error("Microsoft sign-in returned an unexpected redirect URL.");
    }
    if (responseUrl.searchParams.get("state") !== state) {
        throw new Error("Microsoft sign-in state validation failed. Please try again.");
    }
    if (responseUrl.searchParams.has("error")) {
        const description = responseUrl.searchParams.get("error_description");
        throw new Error(description || responseUrl.searchParams.get("error"));
    }

    const code = responseUrl.searchParams.get("code");
    if (!code) {
        throw new Error("Microsoft sign-in did not return an authorization code.");
    }

    const tokenData = await requestMicrosoftToken({
        client_id: MICROSOFT_CLIENT_ID,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        scope: MICROSOFT_SCOPES
    });
    const expiresIn = Number(tokenData.expires_in);
    await setMicrosoftAuthCache({
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || null,
        expiresAt: Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 0) * 1000
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "microsoft:connect" || message?.type === "microsoft:disconnect") {
        if (!sender.url?.startsWith(chrome.runtime.getURL(""))) {
            sendResponse({ ok: false, error: "Microsoft authentication must be started from the extension." });
            return;
        }

        (async () => {
            if (message.type === "microsoft:connect") {
                await connectMicrosoft();
            } else {
                await clearMicrosoftAuthCache();
            }
            sendResponse({ ok: true });
        })().catch((error) => {
            console.error("Microsoft authentication operation failed:", error);
            sendResponse({
                ok: false,
                error: error.message || "Microsoft authentication operation failed."
            });
        });

        return true;
    }

    if (message?.type !== "assignments:get" && message?.type !== "assignments:replace") {
        return;
    }

    (async () => {
        const db = await getReadyDatabase();

        if (message.type === "assignments:get") {
            sendResponse({ ok: true, assignments: await getAllAssignments(db) });
            return;
        }

        const assignments = normalizeAssignments(message.assignments, sender.url);
        await replaceAssignments(db, assignments);
        try {
            const currentAssignments = await getAllAssignments(db);
            await queueAutomaticExport(currentAssignments);
        } catch (error) {
            console.error("Could not run automatic assignment exports:", error);
        }
        sendResponse({ ok: true });
    })().catch((error) => {
        console.error("Assignment database operation failed:", error);
        sendResponse({ ok: false, error: error.message || "Assignment database operation failed." });
    });

    return true;
});
