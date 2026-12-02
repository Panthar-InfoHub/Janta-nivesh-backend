import { createLogger, format, transports, addColors } from 'winston';
const { combine, timestamp, printf, colorize, splat } = format;

// Define your custom color scheme for levels
const customColors = {
    error: 'red',
    warn: 'yellow',
    info: 'green',
    http: 'cyan',
    debug: 'magenta',
};

// Tell Winston about these colors
addColors(customColors);

const customFormat = printf(({ timestamp, level, message, ...meta }) => {
    const splatArgs: any = meta[Symbol.for('splat')] || [];
    const splatString = splatArgs.length ? splatArgs.map((arg: any) => {
        if (typeof arg === 'object') return JSON.stringify(arg, null, 2);
        return String(arg);
    }).join(' ') : '';
    return `${timestamp} [${level}]: ${message} ${splatString}\n`;
});



const logger = createLogger({
    level: 'debug',
    format: combine(
        colorize({ all: true, colors: customColors }),
        timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
        splat(),
        customFormat
    ),
    transports: [
        new transports.Console()
    ],
    exitOnError: false,
});

type ErrorReporter = (error: unknown, distinctId?: string, properties?: Record<string, unknown>) => void;

let error_reporter: ErrorReporter | null = null;

/** Registers a callback (e.g. PostHog capture_exception) to receive all logger.error calls. */
export const set_error_reporter = (reporter: ErrorReporter) => {
    error_reporter = reporter;
};

const original_error = logger.error.bind(logger);
logger.error = ((message: any, ...meta: any[]) => {
    const result = original_error(message, ...meta);

    if (error_reporter) {
        try {
            const skip = meta.some((m) => m && typeof m === "object" && m.skipPosthog === true);
            if (!skip) {
                let err: Error | null = message instanceof Error ? message : null;
                let distinctId = "system";
                const properties: Record<string, unknown> = {
                    logMessage: typeof message === "string" ? message : message?.message || String(message),
                };

                for (const arg of meta) {
                    if (arg instanceof Error) {
                        err = err ?? arg;
                    } else if (arg && typeof arg === "object") {
                        if (arg.error instanceof Error) err = err ?? arg.error;
                        if (typeof arg.user_id === "string") distinctId = arg.user_id;
                        else if (typeof arg.userId === "string") distinctId = arg.userId;
                        Object.assign(properties, arg);
                    } else if (arg !== undefined) {
                        properties.detail = arg;
                    }
                }

                error_reporter(err ?? new Error(String(properties.logMessage)), distinctId, properties);
            }
        } catch {
            // Never let telemetry reporting break logging
        }
    }

    return result;
}) as typeof logger.error;

export default logger;