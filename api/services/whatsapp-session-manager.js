import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { appConfig } from "../config/app-config.js";
import { HttpError } from "../helpers/error.js";
import { normalizeHistoryChatJid, readStoredHistoryChatAlias } from "../helpers/message-history.js";
import { normalizeMessageTarget } from "../helpers/message-target.js";
import { normalizeAccessToken, normalizeSessionId } from "../helpers/session.js";
import { Message } from "../model/message.js";
import { ScheduledMessage } from "../model/scheduled-message.js";
import { buildCommandErrorReply, buildScheduledCommandReply, parseWhatsBotCommand } from "./whatsapp-command.js";
import { WhatsAppSessionAccessStore } from "./whatsapp-session-access-store.js";
import { WhatsAppClientManager } from "./whatsapp-client-manager.js";

/**
 * Manages multiple Baileys WhatsApp sessions for the API runtime.
 */
class WhatsAppSessionManager {
    /**
     * Creates the registry and shared boot queue used by all session lifecycle owners.
     */
    constructor({
        config = appConfig.whatsapp,
        scheduledMessageModel = ScheduledMessage,
        messageModel = Message,
        clientFactory,
        logger = console,
        sessionAccessStore = new WhatsAppSessionAccessStore({ authPath: config.authPath, logger }),
    } = {}) {
        this.config = config;
        this.logger = logger;
        this.scheduledMessageModel = scheduledMessageModel;
        this.messageModel = messageModel;
        this.sessions = new Map();
        this.restorationPromise = null;
        this.clientBootPromise = Promise.resolve();
        this.destroyed = false;
        this.sessionAccessStore = sessionAccessStore;
        this.clientFactory = clientFactory || (sessionConfig => new WhatsAppClientManager(sessionConfig, {
            logger: this.logger,
            messageModel: this.messageModel,
            runClientBoot: operation => this.runClientBoot(operation),
            onSelfCommand: command => this.handleSelfCommand(command),
            buildSelfCommandErrorReply: error => this.buildCommandErrorReply(error),
        }));
    }

    /**
     * Serializes socket boots, including retries, so startup recovery cannot saturate the host.
     */
    runClientBoot(operation) {
        const boot = this.clientBootPromise.then(operation);
        this.clientBootPromise = boot.catch(() => {});
        return boot;
    }

    /**
     * Initializes the registry, then restores persisted sessions sequentially in the background.
     */
    async initialize() {
        await this.sessionAccessStore.initialize();
        if (!this.restorationPromise && !this.destroyed) {
            this.restorationPromise = this.restoreSessions().catch(error => {
                this.logger.error("Could not restore WhatsApp sessions:", error?.message || error);
            });
        }
        return this;
    }

    /**
     * Restores known sessions without letting one failed socket boot stop the others.
     */
    async restoreSessions() {
        const sessionIds = [...new Set([
            this.getDefaultSessionId(),
            ...await this.sessionAccessStore.listSessionIds(),
        ])];
        for (const sessionId of sessionIds) {
            if (this.destroyed) return;
            try {
                if (!await this.hasAuthProfile(sessionId) || this.destroyed) continue;
                await this.ensureSession(sessionId);
            } catch (error) {
                this.logger.error(`Could not restore WhatsApp session ${sessionId}:`, error?.message || error);
            }
        }
    }

    /**
     * Checks for Baileys credentials; a creds file without a paired account cannot restore pairing.
     * Existing credentials are only a restoration candidate, not proof that they are still valid.
     */
    async hasAuthProfile(sessionId) {
        const credsPath = path.join(this.config.authPath, "baileys", normalizeSessionId(sessionId), "creds.json");
        try {
            const creds = JSON.parse(await fs.readFile(credsPath, "utf8"));
            return Boolean(creds?.registered || creds?.me);
        } catch {
            return false;
        }
    }

    /**
     * Returns the default session identifier.
     */
    getDefaultSessionId() {
        return normalizeSessionId(this.config.clientId, { fallback: "main" });
    }

    /**
     * Creates one brand-new session with its own Baileys auth directory.
     */
    async createSession() {
        const sessionId = normalizeSessionId(crypto.randomUUID());
        const session = await this.ensureSession(sessionId);
        const access = await this.sessionAccessStore.createSessionAccess(sessionId);

        return {
            session: this.describeSession(sessionId, session),
            accessToken: access.accessToken,
            recoveryPassword: access.recoveryPassword,
        };
    }

    /**
     * Restores one existing session from its recovery password.
     */
    async loginWithRecoveryPassword(recoveryPassword) {
        const access = await this.sessionAccessStore.loginWithRecoveryPassword(recoveryPassword);
        const session = await this.getSessionState(access.sessionId);

        return {
            session,
            accessToken: access.accessToken,
        };
    }

    /**
     * Ensures one session client exists and has begun initialization.
     */
    async ensureSession(sessionId = this.getDefaultSessionId()) {
        if (this.destroyed) throw new Error("WhatsApp sessions have been stopped.");
        const normalizedSessionId = normalizeSessionId(sessionId);
        const existingSession = this.sessions.get(normalizedSessionId);

        if (existingSession) {
            await existingSession.initialize();
            return existingSession;
        }

        const session = this.clientFactory({
            ...this.config,
            clientId: normalizedSessionId,
        });

        this.sessions.set(normalizedSessionId, session);

        // Keep a failed client manager registered: it owns the bounded recovery timer.
        await session.initialize();
        return session;
    }

    /**
     * Returns session state, including a failed boot's retry state, and boots absent sessions on demand.
     */
    async getSessionState(sessionId = this.getDefaultSessionId()) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const initialization = this.ensureSession(normalizedSessionId);
        const session = this.sessions.get(normalizedSessionId) || await initialization;
        // State reads must expose progress while the socket boots, including a pending retry.
        // The retained client manager records boot failures and owns subsequent recovery.
        initialization.catch(() => {});

        if (session.isReady()) {
            // Reading the contact directory is enrichment, not a prerequisite for sending: a
            // group-metadata read can fail while every route that reports session state must keep
            // answering instead of failing with an opaque error.
            await session.refreshChatDirectory().catch(error => {
                this.logger.error(`Could not refresh the chat directory for session ${normalizedSessionId}:`, error?.message || error);
            });
        }

        return this.describeSession(normalizedSessionId, session);
    }

    /**
     * Reports whether one active session is ready to send, without cloning session state.
     *
     * @param {string} sessionId Session identifier.
     * @returns {boolean} True when the session is active and ready.
     */
    isSessionReady(sessionId) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const session = this.sessions.get(normalizedSessionId);

        return Boolean(session?.isReady?.());
    }

    /**
     * Reports whether one normalized target is addressable from the active session's directory.
     *
     * The lookup is a Set membership check, so the avatar route never clones the whole directory.
     *
     * @param {string} sessionId Session identifier.
     * @param {{ targetType?: string, targetValue?: string, phoneNumber?: string }} target Canonical target.
     * @returns {boolean} True when the active session knows the target.
     */
    hasDirectoryTarget(sessionId, target) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const session = this.sessions.get(normalizedSessionId);

        return Boolean(session?.hasChatDirectoryTarget?.(target));
    }

    /**
     * Verifies a session token. History always requires one, including for the default session.
     */
    async assertAuthorizedSession(sessionId, accessToken, { history = false } = {}) {
        const defaultSessionId = this.getDefaultSessionId();
        if (history) {
            const token = normalizeAccessToken(accessToken);
            if (!token) throw new HttpError(401, "Session token is required.");

            // Some deployments have a paired default session without a registry entry.
            const configuredToken = this.config.historyAccessToken;
            if (sessionId === defaultSessionId && configuredToken) {
                const supplied = crypto.createHash("sha256").update(token).digest();
                const configured = crypto.createHash("sha256").update(configuredToken).digest();
                if (crypto.timingSafeEqual(supplied, configured)
                    && !await this.sessionAccessStore.getBySessionId(sessionId)) return;
            }
        }

        await this.sessionAccessStore.assertSessionAccess(sessionId, accessToken, {
            allowDefaultSession: !history,
            defaultSessionId,
        });
    }

    /**
     * Reads the persisted chat history even when the session has no active socket.
     */
    async listMessageHistory(sessionId, chatJid, limit) {
        const normalizedSessionId = normalizeSessionId(sessionId, { required: true });
        const session = this.sessions.get(normalizedSessionId);
        if (session?.getHistoryChatJids) {
            const chatJids = await session.getHistoryChatJids(chatJid);
            return this.messageModel.listByChat(normalizedSessionId, chatJids, limit);
        }

        const jid = normalizeHistoryChatJid(chatJid);
        const alias = await readStoredHistoryChatAlias(jid, {
            authDirectory: path.join(this.config.authPath, "baileys", normalizedSessionId),
        });
        const chatJids = alias ? [jid, alias] : [jid];
        return this.messageModel.listByChat(normalizedSessionId, chatJids, limit);
    }

    /**
     * Sends an on-demand history request through an already-connected session.
     */
    async requestMessageHistory(sessionId, chatJid, count) {
        const normalizedSessionId = normalizeSessionId(sessionId, { required: true });
        const session = this.sessions.get(normalizedSessionId);
        if (!session?.isReady()) {
            throw new HttpError(503, "WhatsApp session is not ready to request message history.");
        }

        return session.requestMessageHistory(chatJid, count);
    }

    /**
     * Validates one target eagerly when the requested session is already ready.
     */
    async assertMessageTargetReachable(sessionId, target) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const normalizedTarget = normalizeMessageTarget(target);
        const session = await this.ensureSession(normalizedSessionId);

        if (!session.isReady()) {
            return;
        }

        await session.assertTargetReachable(normalizedTarget);
    }

    /**
     * Resolves one profile picture URL through the session's own ready client.
     *
     * @param {string} sessionId Session identifier.
     * @param {{ targetType?: string, targetValue?: string, phoneNumber?: string }} target Canonical target.
     * @returns {Promise<string|null>} Profile picture URL or null when WhatsApp has no photo.
     */
    async getProfilePicUrl(sessionId, target) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const session = await this.ensureSession(normalizedSessionId);

        return await session.getProfilePicUrl(target);
    }

    /**
     * Returns one sync snapshot when the session is already active in memory.
     */
    getKnownSessionState(sessionId = this.getDefaultSessionId()) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const session = this.sessions.get(normalizedSessionId);

        if (!session) {
            return {
                sessionId: normalizedSessionId,
                clientId: normalizedSessionId,
                status: "idle",
                ready: false,
                authenticated: false,
                hasQrCode: false,
                qrCodeDataUrl: null,
                qrCodeUpdatedAt: null,
                connectionState: null,
                loading: {
                    percent: 0,
                    message: null,
                },
                clientInfo: null,
                lastError: null,
                lastEventAt: null,
                disconnectReason: null,
                reconnectAttempt: 0,
                nextReconnectAt: null,
                needsQrCode: false,
            };
        }

        return this.describeSession(normalizedSessionId, session);
    }

    /**
     * Returns the identifiers of sessions that can send messages right now.
     */
    getReadySessionIds() {
        return [...this.sessions.entries()]
            .filter(([, session]) => session.isReady())
            .map(([sessionId]) => sessionId);
    }

    /**
     * Returns how many sessions are active in memory.
     */
    getActiveSessionCount() {
        return this.sessions.size;
    }

    /**
     * Sends one message through the requested WhatsApp session.
     */
    async sendMessage(sessionId, target, message) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const session = await this.ensureSession(normalizedSessionId);
        return await session.sendMessage(target, message);
    }

    /**
     * Destroys every active WhatsApp session.
     */
    async destroy() {
        this.destroyed = true;
        const sessions = [...this.sessions.values()];
        this.sessions.clear();
        await Promise.all(sessions.map(session => session.destroy().catch(() => {})));
    }

    /**
     * Schedules one message received from a self-directed WhatsBot command.
     */
    async handleSelfCommand({ sessionId, body, source }) {
        const normalizedSessionId = normalizeSessionId(sessionId);
        const command = parseWhatsBotCommand(body);
        const scheduledMessage = await this.scheduledMessageModel.create({
            sessionId: normalizedSessionId,
            phoneNumber: command.phoneNumber,
            scheduledFor: command.scheduledFor,
            message: command.message,
        });

        return {
            scheduledMessage,
            reply: buildScheduledCommandReply(scheduledMessage),
            source,
        };
    }

    /**
     * Builds one fallback error reply for a failed self-command attempt.
     */
    buildCommandErrorReply(error) {
        return buildCommandErrorReply(error);
    }

    /**
     * Merges one session identifier into the public session snapshot.
     */
    describeSession(sessionId, session) {
        return {
            sessionId,
            ...session.getSessionState(),
        };
    }
}

const whatsappSessionManager = new WhatsAppSessionManager();

export { WhatsAppSessionManager, whatsappSessionManager };
