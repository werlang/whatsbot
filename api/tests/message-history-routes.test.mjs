import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../app.js";
import { createAppConfig } from "../config/app-config.js";
import { WhatsAppSessionAccessStore } from "../services/whatsapp-session-access-store.js";
import { WhatsAppSessionManager } from "../services/whatsapp-session-manager.js";

const CHAT_JID = "551140048030@c.us";
const PHONE_JID = "551140048030@s.whatsapp.net";
const MAIN_TOKEN = "a".repeat(64);
const ALPHA_TOKEN = "b".repeat(64);

/**
 * Starts an HTTP-only app with an in-memory access registry and an injected history model.
 */
async function startHistoryApi(t, { messageModel, mainRegistryToken, clientFactory = () => assert.fail("Unexpected socket boot") } = {}) {
    const authPath = await fs.mkdtemp(path.join(os.tmpdir(), "whatsbot-history-"));
    t.after(() => fs.rm(authPath, { recursive: true, force: true }));
    const config = createAppConfig({ WHATSAPP_HISTORY_ACCESS_TOKEN: MAIN_TOKEN }).whatsapp;
    const whatsappClient = new WhatsAppSessionManager({
        config: { ...config, authPath },
        messageModel,
        clientFactory,
        sessionAccessStore: new WhatsAppSessionAccessStore({
            authPath,
            sessionAccessModel: {
                async findBySessionId(sessionId) {
                    const token = sessionId === "alpha" ? ALPHA_TOKEN : sessionId === "main" ? mainRegistryToken : null;
                    return token ? { sessionId, accessTokenHash: createHash("sha256").update(token).digest("hex") } : null;
                },
            },
        }),
    });
    const server = createApp({ whatsappClient }).listen(0, "127.0.0.1");
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, "listening");

    const baseUrl = `http://127.0.0.1:${server.address().port}/whatsapp/sessions`;
    const request = (pathname, { token = MAIN_TOKEN, body } = {}) => fetch(`${baseUrl}${pathname}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            "x-whatsbot-session-token": token,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

    return { authPath, request, whatsappClient };
}

test("GET history reads an authorized chat offline in the standard envelope", async t => {
    const messages = [{ messageId: "id-1", body: "Hello" }];
    const listByChat = t.mock.fn(async () => messages);
    const { request } = await startHistoryApi(t, { messageModel: { listByChat } });

    const result = await request(`/main/history?chatJid=${CHAT_JID}`);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await result.json(), { error: false, status: 200, data: { messages } });

    const other = await request("/alpha/history?chatJid=123-456@g.us&limit=1000", { token: ALPHA_TOKEN });
    assert.equal(other.status, 200);
    assert.deepEqual(listByChat.mock.calls.map(call => call.arguments), [
        ["main", [PHONE_JID], 200],
        ["alpha", ["123-456@g.us"], 1000],
    ]);
});

test("GET history includes persisted phone and LID aliases without creating a socket", async t => {
    const listByChat = t.mock.fn(async () => []);
    const { authPath, request } = await startHistoryApi(t, { messageModel: { listByChat } });
    const directory = path.join(authPath, "baileys", "main");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "lid-mapping-551140048030.json"), JSON.stringify("12345"));
    await fs.writeFile(path.join(directory, "lid-mapping-12345_reverse.json"), JSON.stringify("551140048030"));

    assert.equal((await request(`/main/history?chatJid=${CHAT_JID}`)).status, 200);
    assert.equal((await request("/main/history?chatJid=12345@lid")).status, 200);
    assert.deepEqual(listByChat.mock.calls.map(call => call.arguments), [
        ["main", [PHONE_JID, "12345@lid"], 200],
        ["main", ["12345@lid", PHONE_JID], 200],
    ]);
});

test("history requires a token scoped to the selected session", async t => {
    const listByChat = t.mock.fn();
    const { request } = await startHistoryApi(t, { messageModel: { listByChat } });

    for (const [sessionId, token] of [["main", ""], ["main", ALPHA_TOKEN], ["alpha", MAIN_TOKEN]]) {
        const result = await request(`/${sessionId}/history?chatJid=${CHAT_JID}`, { token });
        assert.equal(result.status, 401);
        assert.equal(result.headers.get("cache-control"), "private, no-store");
    }

    const onDemand = await request("/alpha/history/request", { body: { chatJid: CHAT_JID, count: 50 } });
    assert.equal(onDemand.status, 401);
    assert.equal(listByChat.mock.callCount(), 0);
});

test("the default history token is only a fallback for an unregistered default session", async t => {
    const listByChat = t.mock.fn(async () => []);
    const registryToken = "c".repeat(64);
    const { request } = await startHistoryApi(t, { messageModel: { listByChat }, mainRegistryToken: registryToken });
    const url = `/main/history?chatJid=${CHAT_JID}`;

    assert.equal((await request(url)).status, 401);
    assert.equal((await request(url, { token: registryToken })).status, 200);
    assert.equal(listByChat.mock.callCount(), 1);
});

test("history rejects invalid chat addresses, limits, and counts before reaching the model or client", async t => {
    const listByChat = t.mock.fn();
    const { request } = await startHistoryApi(t, { messageModel: { listByChat } });

    for (const query of ["", "?chatJid=status@broadcast", `?chatJid=${CHAT_JID}&chatJid=${CHAT_JID}`,
        ...["0", "1001", "5.5", "1e2", "1&limit=2"].map(limit => `?chatJid=${CHAT_JID}&limit=${limit}`)]) {
        assert.equal((await request(`/main/history${query}`)).status, 400, query);
    }

    for (const body of [{ chatJid: "bad@c.us", count: 50 }, ...[undefined, 0, 51, 2.5, [5]].map(count => ({ chatJid: CHAT_JID, count }))]) {
        assert.equal((await request("/main/history/request", { body })).status, 400, JSON.stringify(body));
    }

    assert.equal(listByChat.mock.callCount(), 0);
});

test("POST history request dispatches only through an active ready session and returns its anchor", async t => {
    const anchor = { key: { remoteJid: "123@lid", fromMe: false, id: "known" }, timestamp: 1776254400000, synthetic: false };
    const dispatch = t.mock.fn(async () => anchor);
    const { request, whatsappClient } = await startHistoryApi(t, {
        clientFactory: () => ({ async initialize() {}, isReady: () => true, requestMessageHistory: dispatch }),
    });
    const body = { chatJid: "123@lid", count: 50 };

    assert.equal((await request("/main/history/request", { body })).status, 503);
    assert.equal(whatsappClient.getActiveSessionCount(), 0);
    await whatsappClient.ensureSession("main");

    const result = await request("/main/history/request", { body });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await result.json(), { error: false, status: 200, data: { anchor } });
    assert.deepEqual(dispatch.mock.calls.map(call => call.arguments), [["123@lid", 50]]);
});
