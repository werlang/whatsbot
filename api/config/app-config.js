/**
 * Reads one integer environment variable with a fallback value.
 */
function readInteger(value, fallback) {
    const parsedValue = Number.parseInt(value, 10);
    return Number.isFinite(parsedValue) ? parsedValue : fallback;
}

/**
 * Reads one port environment variable with a fallback value.
 */
function readPort(value, fallback) {
    const parsedValue = readInteger(value, fallback);

    if (parsedValue < 0 || parsedValue > 65535) {
        return fallback;
    }

    return parsedValue;
}

/**
 * Builds the runtime configuration used by the API service.
 */
function createAppConfig(env = process.env) {
    return {
        host: env.API_HOST || '0.0.0.0',
        port: readPort(env.API_PORT, 3000),
        mysql: {
            database: env.MYSQL_DATABASE || 'whatsbot',
        },
        scheduler: {
            pollIntervalMs: readInteger(env.SCHEDULER_POLL_INTERVAL_MS, 15000),
            batchSize: readInteger(env.SCHEDULER_BATCH_SIZE, 5),
            claimTimeoutMs: Math.max(readInteger(env.SCHEDULER_CLAIM_TIMEOUT_MS, 10 * 60 * 1000), 1000),
        },
        whatsapp: {
            clientId: 'main',
            authPath: '/whatsapp/auth',
            syncFullHistory: String(env.WHATSAPP_SYNC_FULL_HISTORY || '').trim().toLowerCase() === 'true',
            historyAccessToken: (env.WHATSAPP_HISTORY_ACCESS_TOKEN || '').trim().toLowerCase(),
            reconnectMaxAttempts: Math.max(0, readInteger(env.WHATSAPP_RECONNECT_MAX_ATTEMPTS, 5)),
            reconnectDelayMs: Math.max(1, readInteger(env.WHATSAPP_RECONNECT_DELAY_MS, 1000)),
            reconnectMaxDelayMs: Math.max(1, readInteger(env.WHATSAPP_RECONNECT_MAX_DELAY_MS, 30000)),
            reconnectSlowRetryMs: Math.max(1, readInteger(env.WHATSAPP_RECONNECT_SLOW_RETRY_MS, 300000)),
            chatDirectoryRetryMs: Math.max(1, readInteger(env.WHATSAPP_CHAT_DIRECTORY_RETRY_MS, 30000)),
        },
    };
}

const appConfig = createAppConfig();

export { appConfig, createAppConfig, readInteger, readPort };
