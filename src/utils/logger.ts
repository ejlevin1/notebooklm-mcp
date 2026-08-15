/**
 * Console logging utilities with colors and formatting
 * Similar to Python's rich.console
 */

type LogStyleName = "info" | "success" | "warning" | "error" | "debug" | "dim";

/**
 * Verbosity threshold, lowest to highest. Set with `NOTEBOOKLM_LOG_LEVEL`
 * (or `LOG_LEVEL`); defaults to `info`.
 *
 *   silent  nothing at all
 *   error   failures only
 *   warn    + recoverable problems
 *   info    + normal progress (the default)
 *   debug   + full tool arguments and results
 */
export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

const LEVEL_RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

interface LogStyle {
  prefix: string;
  color: string;
  /** Threshold at which a message in this style is emitted. */
  level: Exclude<LogLevel, "silent">;
}

const STYLES: Record<LogStyleName, LogStyle> = {
  info: { prefix: "ℹ️", color: "\x1b[36m", level: "info" }, // Cyan
  success: { prefix: "✅", color: "\x1b[32m", level: "info" }, // Green
  warning: { prefix: "⚠️", color: "\x1b[33m", level: "warn" }, // Yellow
  error: { prefix: "❌", color: "\x1b[31m", level: "error" }, // Red
  debug: { prefix: "🔍", color: "\x1b[35m", level: "debug" }, // Magenta
  dim: { prefix: "  ", color: "\x1b[2m", level: "info" }, // Dim
};

const RESET = "\x1b[0m";

function isLogLevel(value: string): value is LogLevel {
  return value in LEVEL_RANK;
}

/**
 * Resolve the configured level. Read once per Logger construction rather than
 * per message, so a typo surfaces at startup instead of silently degrading to
 * the default on every line.
 */
function resolveLevel(): LogLevel {
  const raw = (process.env.NOTEBOOKLM_LOG_LEVEL || process.env.LOG_LEVEL || "")
    .trim()
    .toLowerCase();
  if (!raw) return "info";
  if (isLogLevel(raw)) return raw;

  // Cannot use the logger here — it is still being constructed.
  console.error(
    `⚠️  Unknown log level "${raw}"; expected one of ${Object.keys(LEVEL_RANK).join(", ")}. ` +
      `Falling back to "info".`
  );
  return "info";
}

/**
 * Logger class for consistent console output
 */
export class Logger {
  private level: LogLevel;

  constructor(level: LogLevel = resolveLevel()) {
    this.level = level;
  }

  /**
   * True when a message at `level` would be emitted. Use to skip building an
   * expensive string (a serialised tool result, say) that would be discarded.
   */
  isEnabled(level: Exclude<LogLevel, "silent">): boolean {
    return LEVEL_RANK[this.level] >= LEVEL_RANK[level];
  }

  /**
   * Log a message in a named style, if the configured level allows it.
   */
  log(message: string, style: LogStyleName = "info"): void {
    const { color, prefix, level } = STYLES[style];
    if (!this.isEnabled(level)) return;

    const timestamp = new Date().toISOString().split("T")[1].slice(0, 8);
    const formattedMessage = `${color}${prefix}  [${timestamp}] ${message}${RESET}`;

    // Use stderr for logs to keep stdout clean for MCP JSON-RPC
    console.error(formattedMessage);
  }

  /**
   * Log info message
   */
  info(message: string): void {
    this.log(message, "info");
  }

  /**
   * Log success message
   */
  success(message: string): void {
    this.log(message, "success");
  }

  /**
   * Log warning message
   */
  warning(message: string): void {
    this.log(message, "warning");
  }

  /**
   * Log error message
   */
  error(message: string): void {
    this.log(message, "error");
  }

  /**
   * Log debug message
   */
  debug(message: string): void {
    this.log(message, "debug");
  }

  /**
   * Log dim message (for less important info)
   */
  dim(message: string): void {
    this.log(message, "dim");
  }

  /**
   * Enable or disable logging entirely. Disabling maps to `silent`; enabling
   * restores whatever the environment asked for, so it cannot accidentally
   * promote a quiet server to verbose.
   */
  setEnabled(enabled: boolean): void {
    this.level = enabled ? resolveLevel() : "silent";
  }

  /** Override the verbosity threshold at runtime. */
  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getLevel(): LogLevel {
    return this.level;
  }
}

/**
 * Global logger instance
 */
export const logger = new Logger();

/**
 * Convenience functions for quick logging
 */
export const log = {
  info: (msg: string) => logger.info(msg),
  success: (msg: string) => logger.success(msg),
  warning: (msg: string) => logger.warning(msg),
  error: (msg: string) => logger.error(msg),
  debug: (msg: string) => logger.debug(msg),
  dim: (msg: string) => logger.dim(msg),
  /** Cheap guard before building a string only `debug` would print. */
  isDebug: () => logger.isEnabled("debug"),
};
