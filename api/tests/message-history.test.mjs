import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { proto } from "baileys";
import { createAppConfig } from "../config/app-config.js";
import { mapHistoryMessage } from "../helpers/message-history.js";
import { WhatsAppClientManager } from "../services/whatsapp-client-manager.js";

const phoneJid = "551140048030@s.whatsapp.net";
const publicJid = "551140048030@c.us";
const lidJid = "12345678901234@lid";
const groupJid = "120363043210123456@g.us";
const sentTimestamp = 1776254400;

/** Creates a manager with a fake transport, a mocked history model and isolated auth files. */
async function createHarness(t, { model, env, onSelfCommand, lidMapping, keys } = {}) {
    const authPath = await fs.mkdtemp(path.join(os.tmpdir(), "whatsbot-history-"));
    const socketCalls = [];
    const socketOptions = [];
    const logs = [];
    const errors = [];
    const socket = {
        ev: new EventEmitter(),
        user: { id: "5551999999999@s.whatsapp.net", name: "Bot" },
        authState: { keys },
        signalRepository: { lidMapping },
        async groupFetchAllParticipating() { return {}; },
        async sendMessage() {},
        async fetchMessageHistory(...args) { socketCalls.push(args); },
    };
    const manager = new WhatsAppClientManager({ ...createAppConfig(env || {}).whatsapp, authPath }, {
        messageModel: model,
        onSelfCommand,
        logger: { error: (...args) => errors.push(args), info: (...args) => logs.push(args) },
        createAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
        createSocket: async (_auth, options) => {
            socketOptions.push(options);
            return socket;
        },
    });
    t.after(async () => {
        await manager.destroy();
        await fs.rm(authPath, { recursive: true, force: true });
    });
    await manager.initialize();
    socket.ev.emit("connection.update", { connection: "open" });

    return { manager, socket, socketCalls, logs, errors, socketOptions };
}

/** Builds the chat envelope emitted on either Baileys event. */
function textMessage(id, extraKey = {}) {
    return {
        key: { id, remoteJid: phoneJid, fromMe: false, ...extraKey },
        messageTimestamp: sentTimestamp,
        message: { conversation: "Oi, tudo bem?" },
    };
}

test("maps incoming text, outgoing captions, media placeholders and group participants", () => {
    const text = { ...textMessage("in"), pushName: "Contato" };
    const { raw, ...stored } = mapHistoryMessage("alpha", text);
    assert.deepEqual(stored, {
        session_id: "alpha",
        chat_jid: phoneJid,
        message_id: "in",
        from_me: false,
        participant: null,
        push_name: "Contato",
        message_type: "conversation",
        body: "Oi, tudo bem?",
        sent_at: new Date("2026-04-15T12:00:00.000Z"),
    });
    assert.deepEqual(JSON.parse(raw), text);

    const groupMessage = {
        ...textMessage("group", { remoteJid: groupJid, fromMe: true, participant: phoneJid }),
        message: { extendedTextMessage: { text: "Em grupo" } },
    };
    const groupRow = mapHistoryMessage("alpha", groupMessage);
    assert.equal(groupRow.chat_jid, groupJid);
    assert.equal(groupRow.participant, phoneJid);
    assert.equal(groupRow.from_me, true);
    assert.equal(groupRow.body, "Em grupo");
    assert.equal(groupRow.message_type, "extendedTextMessage");

    const media = proto.WebMessageInfo.fromObject({
        ...textMessage("media", { remoteJid: lidJid, fromMe: true }),
        message: { ephemeralMessage: { message: { imageMessage: {} } } },
    });
    media.key.remoteJidAlt = phoneJid;
    const mediaRow = mapHistoryMessage("alpha", media);
    assert.equal(mediaRow.message_type, "imageMessage");
    assert.equal(mediaRow.body, "[image]");
    assert.equal(JSON.parse(mediaRow.raw).key.remoteJidAlt, phoneJid);
    const caption = mapHistoryMessage("alpha", { ...media, message: { videoMessage: { caption: "Consulta" } } });
    assert.equal(caption.body, "Consulta");
});

test("retains keyed undated messages and cannot persist an envelope without a message ID", () => {
    const undated = { ...textMessage("undated"), messageTimestamp: undefined };
    assert.equal(mapHistoryMessage("alpha", undated).sent_at, null);
    assert.equal(mapHistoryMessage("alpha", { key: { remoteJid: phoneJid } }), null);
});

test("history preserves message envelopes without storing WhatsApp app-state or group encryption keys", () => {
    const message = proto.WebMessageInfo.fromObject({
        ...textMessage("key-share"),
        message: { protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE,
            appStateSyncKeyShare: { keys: [{ keyData: { keyData: Buffer.from("fixture") } }] },
        } },
    });
    const row = mapHistoryMessage("alpha", message);

    assert.equal(row.message_id, "key-share");
    assert.deepEqual(JSON.parse(row.raw).message.protocolMessage, { type: "APP_STATE_SYNC_KEY_SHARE" });
    assert.equal(message.message.protocolMessage.appStateSyncKeyShare.keys.length, 1);

    const group = proto.WebMessageInfo.fromObject({
        ...textMessage("group-key-share", { remoteJid: groupJid }),
        message: {
            conversation: "Group text",
            senderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: Buffer.from("fixture") },
            fastRatchetKeySenderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: Buffer.from("fixture") },
        },
    });
    const groupRow = mapHistoryMessage("alpha", group);
    assert.equal(groupRow.body, "Group text");
    assert.deepEqual(JSON.parse(groupRow.raw).message, { conversation: "Group text" });
});

test("persists all socket upsert types and isolates failed writes from the rest of a batch", async t => {
    const writes = [];
    const model = {
        async upsert(row) {
            writes.push(row);
            if (row.message_id === "failed") throw Object.assign(new Error("private content"), { code: "SQL_DOWN" });
        },
    };
    const { socket, errors } = await createHarness(t, { model });
    socket.ev.emit("messages.upsert", {
        type: "outside-command-types",
        messages: [textMessage("failed"), textMessage("outgoing", { fromMe: true })],
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(writes.map(row => [row.message_id, row.from_me]), [["failed", false], ["outgoing", true]]);
    assert.deepEqual(errors, [["Could not persist WhatsApp message for session main:", "SQL_DOWN"]]);
});

test("history storage does not delay dispatch of a live self command", async t => {
    const pendingWrite = Promise.withResolvers();
    const calls = [];
    const { manager } = await createHarness(t, {
        model: { upsert: () => pendingWrite.promise },
        onSelfCommand: async command => { calls.push(command.body); return { reply: "ok" }; },
    });
    const command = "@whatsbot 5551999999999 2026-11-20-10-00-00 hello";
    const processing = manager.handleMessagesUpsert({ type: "notify", messages: [{
        ...textMessage("command", { fromMe: true, remoteJid: "5551999999999@s.whatsapp.net" }),
        message: { conversation: command },
    }] });
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls, [command]);
    } finally {
        pendingWrite.resolve();
        await processing;
    }
});

test("graceful shutdown waits for an accepted history batch to finish", async t => {
    const pendingWrite = Promise.withResolvers();
    const writes = [];
    const model = { async upsert(row) {
        writes.push(row.message_id);
        if (row.message_id === "first") await pendingWrite.promise;
    } };
    const { manager, socket } = await createHarness(t, { model });
    socket.ev.emit("messaging-history.set", { messages: [textMessage("first"), textMessage("second")] });
    let stopped = false;
    const shutdown = manager.destroy().then(() => { stopped = true; });

    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(stopped, false);
        assert.deepEqual(writes, ["first"]);
    } finally {
        pendingWrite.resolve();
        await shutdown;
    }
    assert.deepEqual(writes, ["first", "second"]);
});

test("persists buffered on-demand messages with a locally resolved phone JID and logs one batch summary", async t => {
    const writes = [];
    const { manager, socket, logs } = await createHarness(t, {
        model: { async upsert(row) { writes.push(row); } },
        lidMapping: { async getPNForLID(jid) { assert.equal(jid, lidJid); return phoneJid; } },
    });
    socket.ev.emit("messaging-history.set", {
        messages: [textMessage("older", { remoteJid: lidJid })],
        chats: [{ id: groupJid, name: "Grupo" }],
        progress: 75,
        isLatest: false,
        syncType: proto.HistorySync.HistorySyncType.ON_DEMAND,
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(writes[0].chat_jid, phoneJid);
    assert.equal(JSON.parse(writes[0].raw).key.remoteJid, lidJid);
    assert.deepEqual(await manager.getHistoryChatJids(publicJid), [phoneJid, lidJid]);
    assert.equal(manager.getSessionState().chatDirectory.groups[0].chatId, groupJid);
    assert.deepEqual(logs, [["WhatsApp history batch for session main:", {
        progress: 75, isLatest: false, syncType: 6, isOnDemand: true, messageCount: 1,
    }]]);
});

test("archived hosted phone and LID messages are indexed under their public chat aliases", async t => {
    const writes = [];
    const { manager } = await createHarness(t, {
        model: { async upsert(row) { writes.push(row); } },
    });
    const hostedPn = "551140048030@hosted";
    const hostedLid = "12345678901234@hosted.lid";
    await manager.ingestHistorySet({
        chats: [{ id: hostedLid, pnJid: hostedPn }],
        messages: [
            textMessage("hosted-pn", { remoteJid: hostedPn }),
            textMessage("hosted-lid", { remoteJid: hostedLid }),
        ],
    });

    assert.deepEqual(writes.map(row => row.chat_jid), [phoneJid, phoneJid]);
    assert.deepEqual(writes.map(row => JSON.parse(row.raw).key.remoteJid), [hostedPn, hostedLid]);
});

test("resolves a persisted alias after startup and falls back when the local auth store fails", async t => {
    const authReads = [];
    const { manager } = await createHarness(t, {
        keys: {
            async get(category, ids) {
                authReads.push([category, ids]);
                if (ids[0] === "12345678901234_reverse") throw new Error("local key store is unavailable");
                return { 551140048030: "12345678901234" };
            },
        },
    });

    assert.deepEqual(await manager.getHistoryChatJids(publicJid), [phoneJid, lidJid]);
    assert.deepEqual(await manager.getHistoryChatJids(lidJid), [lidJid]);
    assert.deepEqual(await manager.getHistoryChatJids(groupJid), [groupJid]);
    assert.deepEqual(authReads, [["lid-mapping", ["551140048030"]], ["lid-mapping", ["12345678901234_reverse"]]]);
});

test("requests history using a synthetic random anchor and waits only for the socket send", async t => {
    const lookups = [];
    const { manager, socketCalls, logs, socketOptions } = await createHarness(t, {
        model: { async findOldest(...args) { lookups.push(args); return null; } },
    });
    t.mock.method(Date, "now", () => 1776254400123);

    const anchor = await manager.requestMessageHistory(publicJid, 20);

    assert.deepEqual(lookups, [["main", [phoneJid]]]);
    assert.deepEqual(socketCalls, [[20, anchor.key, 1776254400123]]);
    assert.equal(anchor.synthetic, true);
    assert.equal(anchor.timestamp, 1776254400123);
    assert.equal(anchor.key.remoteJid, phoneJid);
    assert.equal(anchor.key.fromMe, false);
    assert.match(anchor.key.id, /^3EB0[A-F0-9]{16}$/);
    assert.deepEqual(logs, [["Using an experimental synthetic history anchor for session main."]]);
    assert.deepEqual(socketOptions, [{ syncFullHistory: false }]);
});

test("reuses the stored original anchor until a new history write and enables full batches when configured", async t => {
    const previous = { key: { id: "original", remoteJid: lidJid, fromMe: true }, timestamp: 1776254400123 };
    const earlier = { key: { id: "earlier", remoteJid: phoneJid, fromMe: false }, timestamp: 1776254300000 };
    const lookups = [];
    let oldest = previous;
    const { manager, socketCalls, socketOptions } = await createHarness(t, {
        env: { WHATSAPP_SYNC_FULL_HISTORY: "true" },
        model: {
            async findOldest(...args) { lookups.push(args); return oldest; },
            async upsert() { oldest = earlier; },
        },
    });

    assert.deepEqual(await manager.requestMessageHistory(publicJid, 50), { ...previous, synthetic: false });
    assert.deepEqual(await manager.requestMessageHistory(phoneJid, 5), { ...previous, synthetic: false });
    await manager.ingestHistorySet({ messages: [textMessage("earlier")] });
    assert.deepEqual(await manager.requestMessageHistory(publicJid, 5), { ...earlier, synthetic: false });

    assert.deepEqual(lookups, [["main", [phoneJid]], ["main", [phoneJid]]]);
    assert.deepEqual(socketCalls, [[50, previous.key, 1776254400123], [5, previous.key, 1776254400123], [5, earlier.key, 1776254300000]]);
    assert.equal(socketOptions[0].syncFullHistory, true);
    assert.deepEqual(socketOptions[0].browser.slice(0, 2), ["Mac OS", "Desktop"]);
    assert.equal(socketOptions[0].shouldSyncHistoryMessage({ syncType: proto.HistorySync.HistorySyncType.FULL }), true);
});
