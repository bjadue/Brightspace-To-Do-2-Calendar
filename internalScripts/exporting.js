function exportToICS(items) {
    if (!Array.isArray(items) || items.length === 0) {
        alert("No assignments available to export!");
        return;
    }

    const escapeICS = (value) => String(value || '')
        .replace(/\\/g, '\\\\')
        .replace(/\r?\n/g, '\\n')
        .replace(/([,;])/g, '\\$1');

    const formatDateForICS = (dateValue) => {
        if (!dateValue) return null;

        const date = new Date(dateValue);
        if (Number.isNaN(date.getTime())) return null;

        return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    };

    let icsContent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Brightspace To-Do Exporter//EN\r\n";

    items.forEach(item => {
        const startDate = formatDateForICS(item.startDateTime || item.dueDate);
        const endDate = formatDateForICS(item.endDateTime || item.dueDate);

        icsContent += "BEGIN:VEVENT\r\n";
        icsContent += `SUMMARY:${escapeICS(item.name || 'Untitled Assignment')}\r\n`;
        icsContent += `DESCRIPTION:${escapeICS(item.assDesc || 'No description provided')}`;
        if (item.assLink) {
            icsContent += `\\nLink: ${escapeICS(item.assLink)}`;
        }
        icsContent += `LOCATION:${escapeICS(item.courName)}\r\n`;
        if (startDate && endDate) {
            icsContent += `DTSTART:${startDate}\r\n`;
            icsContent += `DTEND:${endDate}\r\n`;
        }
        icsContent += "END:VEVENT\r\n";
    });

    icsContent += "END:VCALENDAR\r\n";

    const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'brightspace-assignments.ics';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    console.log("ICS file generated with " + items.length + " items.");
}

function getGoogleAccessToken() {
    return new Promise((resolve, reject) => {
        chrome.identity.getAuthToken({ interactive: false }, (result) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            const token = typeof result === 'string' ? result : result?.token;
            if (!token) {
                reject(new Error("Connect Google Tasks before exporting."));
                return;
            }
            resolve(token);
        });
    });
}

function removeCachedGoogleToken(token) {
    return new Promise((resolve, reject) => {
        chrome.identity.removeCachedAuthToken({ token }, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve();
        });
    });
}

async function requestGoogleTasks(path, token, options = {}, retry = true) {
    const response = await fetch(`https://tasks.googleapis.com/tasks/v1/${path}`, {
        ...options,
        headers: {
            "Authorization": `Bearer ${token}`,
            ...(options.headers || {})
        }
    });

    if (response.status === 401 && retry) {
        await removeCachedGoogleToken(token);
        const freshToken = await getGoogleAccessToken();
        return requestGoogleTasks(path, freshToken, options, false);
    }

    if (!response.ok) {
        throw new Error(`Google Tasks returned ${response.status}: ${await response.text()}`);
    }
    return response;
}

function getTaskTitleMatchKey(title) {
    if (typeof title !== "string") return null;
    const key = title.trim().toLowerCase();
    return key && key !== "unknown" ? key : null;
}

function findTasksByTitle(tasks, title) {
    const key = getTaskTitleMatchKey(title);
    if (!key) return [];

    return tasks.filter((task) =>
        !task.deleted && getTaskTitleMatchKey(task.title) === key
    );
}

function hasAssignmentDescription(item) {
    return typeof item.assDesc === "string" && item.assDesc.trim().length > 0;
}

async function fetchGoogleTaskLists(token) {
    const taskLists = [];
    let pageToken;

    do {
        const query = new URLSearchParams({ maxResults: "100" });
        if (pageToken) query.set("pageToken", pageToken);

        const response = await requestGoogleTasks(
            `users/@me/lists?${query.toString()}`,
            token
        );
        const data = await response.json();
        if (Array.isArray(data.items)) taskLists.push(...data.items);
        pageToken = data.nextPageToken;
    } while (pageToken);

    return taskLists;
}

async function fetchGoogleTasks(token, taskListId) {
    const tasks = [];
    let pageToken;

    do {
        const query = new URLSearchParams({
            maxResults: "100",
            showCompleted: "true",
            showHidden: "true"
        });
        if (pageToken) query.set("pageToken", pageToken);

        const response = await requestGoogleTasks(
            `lists/${encodeURIComponent(taskListId)}/tasks?${query.toString()}`,
            token
        );
        const data = await response.json();
        if (Array.isArray(data.items)) tasks.push(...data.items);
        pageToken = data.nextPageToken;
    } while (pageToken);

    return tasks;
}

export async function getGoogleTaskLists() {
    const token = await getGoogleAccessToken();
    return fetchGoogleTaskLists(token);
}

function formatTaskDue(item) {
    const value = item.endDateTime || item.dueDate;
    if (!value) return undefined;

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return undefined;

    // api does not take the time (why)
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}T00:00:00.000Z`;
}

async function exportToGoogleTasks(items, requestedListTitle) {
    if (!Array.isArray(items) || items.length === 0) {
        alert("Select at least one assignment to export.");
        return;
    }
    if (typeof requestedListTitle !== "string" || !requestedListTitle.trim()) {
        alert("Choose or enter a Google Task List name.");
        return;
    }

    let created = 0;
    let updated = 0;
    let duplicateGroups = 0;
    try {
        const token = await getGoogleAccessToken();
        const listTitle = requestedListTitle.trim();
        const taskLists = await fetchGoogleTaskLists(token);
        const matchingLists = taskLists.filter((taskList) => taskList.title === listTitle);
        if (matchingLists.length > 1) {
            throw new Error(`More than one Google Task List is named "${listTitle}". Rename a list and try again.`);
        }

        let taskList = matchingLists[0];
        if (!taskList) {
            const response = await requestGoogleTasks("users/@me/lists", token, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ title: listTitle })
            });
            taskList = await response.json();
        }
        if (!taskList?.id) {
            throw new Error(`Could not resolve the Google Task List "${listTitle}".`);
        }

        const existingTasks = await fetchGoogleTasks(token, taskList.id);
        for (const item of items) {
            const notes = [
                item.courName && `Course: ${item.courName}`,
                item.assDesc,
                item.assLink && `\nLink: \n${item.assLink}`
            ].filter(Boolean).join("\n\n");

            const task = {
                title: item.name || "Untitled Assignment",
                notes
            };
            const due = formatTaskDue(item);
            if (due) task.due = due;

            const matches = findTasksByTitle(existingTasks, item.name);
            if (matches.length > 1) duplicateGroups++;

            if (matches.length > 0) {
                const existingTask = matches[0];
                if (
                    !hasAssignmentDescription(item) &&
                    typeof existingTask.notes === "string" &&
                    existingTask.notes.trim()
                ) {
                    task.notes = existingTask.notes;
                }
                await requestGoogleTasks(
                    `lists/${encodeURIComponent(taskList.id)}/tasks/${encodeURIComponent(existingTask.id)}`,
                    token,
                    {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(task)
                    }
                );
                Object.assign(existingTask, task);
                updated++;
            } else {
                const response = await requestGoogleTasks(
                    `lists/${encodeURIComponent(taskList.id)}/tasks`,
                    token,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ ...task, status: "needsAction" })
                    }
                );
                const createdTask = await response.json();
                existingTasks.push(createdTask);
                created++;
            }
        }

        let summary = `Exported ${created} new and updated ${updated} existing task(s) in "${taskList.title}".`;
        if (duplicateGroups > 0) {
            summary += ` ${duplicateGroups} assignment name(s) had multiple existing tasks; only one match was updated and the others were left unchanged.`;
        }
        alert(summary);
    } catch (error) {
        console.error("Google Tasks export failed:", error);
        alert(`Export stopped after creating ${created} and updating ${updated} of ${items.length} task(s): ${error.message}`);
    }
}

const MICROSOFT_CLIENT_ID = "530a6006-a467-4100-b55e-f443670873f8";
const MICROSOFT_AUTH_STORAGE_KEY = "microsoftAuth";
const MICROSOFT_AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const MICROSOFT_SCOPES = "offline_access https://graph.microsoft.com/Tasks.ReadWrite";

function getMicrosoftAuthCache() {
    return new Promise((resolve, reject) => {
        chrome.storage.session.get(MICROSOFT_AUTH_STORAGE_KEY, (result) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve(result[MICROSOFT_AUTH_STORAGE_KEY] || null);
        });
    });
}

function setMicrosoftAuthCache(auth) {
    return new Promise((resolve, reject) => {
        chrome.storage.session.set({ [MICROSOFT_AUTH_STORAGE_KEY]: auth }, () => {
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
        chrome.storage.session.remove(MICROSOFT_AUTH_STORAGE_KEY, () => {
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

function createMicrosoftAuthCache(tokenData, previousRefreshToken) {
    const expiresIn = Number(tokenData.expires_in);
    return {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || previousRefreshToken || null,
        expiresAt: Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 0) * 1000
    };
}

export async function connectMicrosoft() {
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
    await setMicrosoftAuthCache(createMicrosoftAuthCache(tokenData));
}

export async function isMicrosoftConnected() {
    const auth = await getMicrosoftAuthCache();
    return Boolean(auth?.accessToken || auth?.refreshToken);
}

export async function disconnectMicrosoft() {
    await clearMicrosoftAuthCache();
}

async function getMicrosoftAccessToken(forceRefresh = false) {
    const auth = await getMicrosoftAuthCache();
    if (!auth) {
        throw new Error("Connect Microsoft To Do before exporting.");
    }
    if (!forceRefresh && auth.accessToken && auth.expiresAt > Date.now() + 60_000) {
        return auth.accessToken;
    }
    if (!auth.refreshToken) {
        await clearMicrosoftAuthCache();
        throw new Error("Your Microsoft sign-in expired. Connect Microsoft To Do again.");
    }

    try {
        const tokenData = await requestMicrosoftToken({
            client_id: MICROSOFT_CLIENT_ID,
            grant_type: "refresh_token",
            refresh_token: auth.refreshToken,
            scope: MICROSOFT_SCOPES
        });
        const refreshedAuth = createMicrosoftAuthCache(tokenData, auth.refreshToken);
        await setMicrosoftAuthCache(refreshedAuth);
        return refreshedAuth.accessToken;
    } catch (error) {
        await clearMicrosoftAuthCache();
        throw new Error(`Could not refresh Microsoft sign-in. Connect again. ${error.message}`);
    }
}

async function requestMicrosoftGraph(path, token, options = {}, retry = true) {
    const url = path.startsWith("https://")
        ? path
        : `https://graph.microsoft.com/v1.0${path}`;
    const response = await fetch(url, {
        ...options,
        headers: {
            "Authorization": `Bearer ${token}`,
            ...(options.headers || {})
        }
    });

    if (response.status === 401 && retry) {
        const freshToken = await getMicrosoftAccessToken(true);
        return requestMicrosoftGraph(path, freshToken, options, false);
    }
    if (!response.ok) {
        throw new Error(
            `Microsoft Graph returned ${response.status} for ${new URL(url).pathname}: ${await response.text()}`
        );
    }
    return response;
}

async function fetchMicrosoftTaskLists(token) {
    const taskLists = [];
    let nextUrl = "https://graph.microsoft.com/v1.0/me/todo/lists";

    while (nextUrl) {
        const url = new URL(nextUrl);
        if (url.origin !== "https://graph.microsoft.com") {
            throw new Error("Microsoft Graph returned an unexpected pagination URL.");
        }
        const response = await requestMicrosoftGraph(url.toString(), token);
        const data = await response.json();
        if (!Array.isArray(data.value)) {
            throw new Error("Microsoft Graph returned an invalid task list response.");
        }
        taskLists.push(...data.value);
        nextUrl = data["@odata.nextLink"] || null;
    }
    return taskLists;
}

export async function getMicrosoftTaskLists() {
    const token = await getMicrosoftAccessToken();
    return fetchMicrosoftTaskLists(token);
}

async function fetchMicrosoftTasks(token, taskListId) {
    const tasks = [];
    let nextUrl = `https://graph.microsoft.com/v1.0/me/todo/lists/${encodeURIComponent(taskListId)}/tasks`;

    while (nextUrl) {
        const url = new URL(nextUrl);
        if (url.origin !== "https://graph.microsoft.com") {
            throw new Error("Microsoft Graph returned an unexpected task pagination URL.");
        }
        const response = await requestMicrosoftGraph(url.toString(), token);
        const data = await response.json();
        if (!Array.isArray(data.value)) {
            throw new Error("Microsoft Graph returned an invalid task response.");
        }
        tasks.push(...data.value);
        nextUrl = data["@odata.nextLink"] || null;
    }
    return tasks;
}

function formatMicrosoftTaskDue(item) {
    const value = item.endDateTime || item.dueDate;
    if (!value) return undefined;

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return undefined;
    return {
        dateTime: date.toISOString().replace(/Z$/, ""),
        timeZone: "UTC"
    };
}

async function exportToMicrosoftTasks(items, requestedListName) {
    if (!Array.isArray(items) || items.length === 0) {
        alert("Select at least one assignment to export.");
        return;
    }
    if (typeof requestedListName !== "string" || !requestedListName.trim()) {
        alert("Choose or enter a Microsoft To Do list name.");
        return;
    }

    let created = 0;
    let updated = 0;
    let duplicateGroups = 0;
    try {
        const token = await getMicrosoftAccessToken();
        const listName = requestedListName.trim();
        const taskLists = await fetchMicrosoftTaskLists(token);
        const matchingLists = taskLists.filter((taskList) => taskList.displayName === listName);
        if (matchingLists.length > 1) {
            throw new Error(`More than one Microsoft To Do list is named "${listName}". Rename a list and try again.`);
        }

        let taskList = matchingLists[0];
        if (!taskList) {
            const response = await requestMicrosoftGraph("/me/todo/lists", token, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ displayName: listName })
            });
            taskList = await response.json();
        }
        if (!taskList?.id) {
            throw new Error(`Could not resolve the Microsoft To Do list "${listName}".`);
        }

        const existingTasks = await fetchMicrosoftTasks(token, taskList.id);
        for (const item of items) {
            const notes = [
                item.courName && `Course: ${item.courName}`,
                item.assDesc,
                item.assLink && `Assignment: ${item.assLink}`
            ].filter(Boolean).join("\n\n");
            const task = {
                title: item.name || "Untitled Assignment",
                body: { contentType: "text", content: notes }
            };
            const dueDateTime = formatMicrosoftTaskDue(item);
            if (dueDateTime) task.dueDateTime = dueDateTime;
            const matches = findTasksByTitle(existingTasks, item.name);
            if (matches.length > 1) duplicateGroups++;

            if (matches.length > 0) {
                const existingTask = matches[0];
                if (
                    !hasAssignmentDescription(item) &&
                    typeof existingTask.body?.content === "string" &&
                    existingTask.body.content.trim()
                ) {
                    task.body = existingTask.body;
                }
                await requestMicrosoftGraph(
                    `/me/todo/lists/${encodeURIComponent(taskList.id)}/tasks/${encodeURIComponent(existingTask.id)}`,
                    token,
                    {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(task)
                    }
                );
                Object.assign(existingTask, task);
                updated++;
            } else {
                const response = await requestMicrosoftGraph(
                    `/me/todo/lists/${encodeURIComponent(taskList.id)}/tasks`,
                    token,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ ...task, status: "notStarted" })
                    }
                );
                const createdTask = await response.json();
                existingTasks.push(createdTask);
                created++;
            }
        }

        let summary = `Exported ${created} new and updated ${updated} existing task(s) in "${taskList.displayName}".`;
        if (duplicateGroups > 0) {
            summary += ` ${duplicateGroups} assignment name(s) had multiple existing tasks; only one match was updated and the others were left unchanged.`;
        }
        alert(summary);
    } catch (error) {
        console.error("Microsoft To Do export failed:", error);
        alert(`Export stopped after creating ${created} and updating ${updated} of ${items.length} task(s): ${error.message}`);
    }
}

export function initializeExport(method, items, listTitle){
    console.log("Export initialized for " + method);
    if (method === "ics"){
        exportToICS(items);
    } else if (method === "google") {
        return exportToGoogleTasks(items, listTitle);
    } else if (method === "microsoft") {
        return exportToMicrosoftTasks(items, listTitle);
    } else {
        console.log("export initialized. invalid method (yeah idk what this is)");
    }
}

console.log('Script loaded but we not running');