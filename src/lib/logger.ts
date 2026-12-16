import { LOG_LEVEL } from 'astro:env/server';

import { requestContext } from './request-context';
import { type Logger, LogLevel } from './types';

/**
 * Parse the log level from the environment variable.
 * Available levels: DEBUG, INFO, WARN, ERROR
 * Defaults to INFO.
 *
 * @param level - The log level to parse.
 * @returns The parsed log level.
 */
function parseLogLevel(level: string): LogLevel {
  const levels: Record<string, LogLevel> = {
    DEBUG: LogLevel.DEBUG,
    INFO: LogLevel.INFO,
    WARN: LogLevel.WARN,
    ERROR: LogLevel.ERROR,
  };
  return levels[level] ?? LogLevel.INFO;
}

function toFields(arg: unknown): object {
  if (arg instanceof Error) {
    return {
      error: arg.message,
      stack: arg.stack,
      cause: arg.cause ? String(arg.cause) : undefined,
    };
  }
  return typeof arg === 'object' && arg !== null ? arg : { detail: arg };
}

// One JSON object per line, so log entries can be parsed and filtered.
function formatLine(level: string, message: string, args: unknown[]): string {
  return JSON.stringify({
    level,
    message,
    cf_ray: requestContext.getStore()?.cfRay,
    ...Object.assign({}, ...args.map(toFields)),
  });
}

/**
 * Console implementation of the Logger interface that supports log level filtering.
 *
 * @example
 *   // Show info and above (default behavior)
 *   const logger = consoleLogger();
 *
 *   // Show all logs including debug
 *   const logger = consoleLogger(LogLevel.DEBUG);
 *
 *   // Show only errors
 *   const logger = consoleLogger(LogLevel.ERROR);
 *
 * @param level - The minimum log level to display. Defaults to LogLevel.INFO.
 * @returns A Logger instance that writes to the console.
 */
export function consoleLogger(level: LogLevel = LogLevel.INFO): Logger {
  return {
    debug: (message: string, ...args: unknown[]): void => {
      if (level <= LogLevel.DEBUG) {
        console.debug(formatLine('debug', message, args));
      }
    },
    info: (message: string, ...args: unknown[]): void => {
      if (level <= LogLevel.INFO) {
        console.info(formatLine('info', message, args));
      }
    },
    warn: (message: string, ...args: unknown[]): void => {
      if (level <= LogLevel.WARN) {
        console.warn(formatLine('warn', message, args));
      }
    },
    error: (message: string, ...args: unknown[]): void => {
      if (level <= LogLevel.ERROR) {
        console.error(formatLine('error', message, args));
      }
    },
  };
}

export const logger = consoleLogger(parseLogLevel(LOG_LEVEL));
