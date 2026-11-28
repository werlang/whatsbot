import assert from "node:assert/strict";
import test from "node:test";
import { Mysql } from "../helpers/mysql.js";
import { Message } from "../model/message.js";

const sessionId = "main";
const chatJid = "551140048030@s.whatsapp.net";
const sentAt = new Date("2026-11-19T12:00:00.000Z");
const row = {
    session_id: sessionId,
    chat_jid: chatJid,
    message_id: "3EB00123",
    from_me: false,
    participant: null,
    push_name: "Example",
    message_type: "conversation",
    body: "Today's appointment",
    sent_at: sentAt,
    raw: '{"key":{"remoteJid":"551140048030@c.us"},"messageTimestamp":"1795089600","message":{"conversation":"Today"}}',
};

/** Installs an in-process substitute for the external MySQL executor. */
function mockMysql(t, execute) {
    const originalConnection = Mysql.connection;
    t.mock.method(Mysql, "connect", async () => Mysql);
    Mysql.connection = { execute };
    t.after(() => { Mysql.connection = originalConnection; });
}

test("message replay uses the session and message ID uniqueness constraint and preserves the first copy", async t => {
    const records = new Map();
    mockMysql(t, async (sql, values) => {
        assert.match(sql, /^INSERT INTO messages /);
        assert.match(sql, /VALUES \(\?, \?, \?, \?, \?, \?, \?, \?, \?, \?\) AS incoming\s+ON DUPLICATE KEY UPDATE/);
        assert.match(sql, /sent_at = COALESCE\(messages.sent_at, incoming.sent_at\)$/);
        assert.equal(sql.includes("Today's appointment"), false);
        const [session, , messageId] = values;
        const key = `${session}:${messageId}`;
        if (!records.has(key)) records.set(key, values);
        return [{ affectedRows: 1 }];
    });

    await Promise.all([
        Message.upsert(row),
        Message.upsert({ ...row, body: "replayed payload" }),
        Message.upsert({ ...row, session_id: "other" }),
    ]);

    assert.equal(records.size, 2);
    assert.deepEqual(records.get("main:3EB00123"), [
        "main", "551140048030@s.whatsapp.net", "3EB00123", false, null, "Example",
        "conversation", "Today's appointment", sentAt, row.raw,
    ]);
    assert.equal(records.get("other:3EB00123")[0], "other");
});

test("chat history returns the latest limited rows in chronological order without raw payloads", async t => {
    mockMysql(t, async (sql, values) => {
        assert.match(sql, /WHERE `session_id` = \? AND `chat_jid` IN \(\?, \?\)/);
        assert.match(sql, /ORDER BY `sent_at` DESC, `id` DESC LIMIT 2$/);
        assert.doesNotMatch(sql, /`raw`/);
        assert.deepEqual(values, ["main", "551140048030@s.whatsapp.net", "1234@lid"]);
        return [[
            { ...row, id: 8, message_id: "more-recent", from_me: 1, sent_at: "2026-11-19 12:01:00.123" },
            { ...row, id: 7, from_me: 0 },
        ]];
    });

    const messages = await Message.listByChat(sessionId, [chatJid, "1234@lid"], 2);

    assert.deepEqual(messages.map(({ messageId, sentAt, fromMe }) => ({ messageId, sentAt, fromMe })), [
        { messageId: "3EB00123", sentAt: "2026-11-19T12:00:00.000Z", fromMe: false },
        { messageId: "more-recent", sentAt: "2026-11-19T12:01:00.123Z", fromMe: true },
    ]);
    assert.equal(messages[0].body, "Today's appointment");
    assert.equal(Object.hasOwn(messages[0], "raw"), false);
});

test("the oldest dated message keeps the original wire JID for an on-demand request", async t => {
    mockMysql(t, async (sql, values) => {
        assert.match(sql, /WHERE `session_id` = \? AND `chat_jid` = \? AND `sent_at` IS NOT NULL/);
        assert.match(sql, /ORDER BY `sent_at` ASC, `id` ASC LIMIT 1$/);
        assert.equal(values[0], "main");
        return [values[1] === chatJid ? [row] : []];
    });

    assert.deepEqual(await Message.findOldest(sessionId, chatJid), {
        key: { id: "3EB00123", remoteJid: "551140048030@c.us", fromMe: false },
        timestamp: 1795089600,
    });
    assert.equal(await Message.findOldest(sessionId, "unknown@lid"), null);
});

test("database startup applies the same idempotent schema on repeated initialization", async t => {
    const statements = [];
    mockMysql(t, async sql => {
        statements.push(sql);
        return [[]];
    });

    await Mysql.waitForReady({ attempts: 1 });
    await Mysql.waitForReady({ attempts: 1 });

    assert.equal(statements.length, 4);
    assert.equal(statements[0], "SELECT 1");
    assert.match(statements[1], /^CREATE TABLE IF NOT EXISTS messages \(/);
    assert.match(statements[1], /UNIQUE KEY \w+ \(session_id, message_id\)/);
    assert.deepEqual(statements.slice(2), statements.slice(0, 2));
});
