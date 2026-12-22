import winston from 'winston';
import path from 'path';

const APP_LABEL = 'FinTrack 🚀';

const LEVEL_COLORS: Record<string, string> = {
  error: '\x1b[31m',
  warn:  '\x1b[33m',
  info:  '\x1b[36m',
  debug: '\x1b[90m',
};
const RESET = '\x1b[0m';

const consoleFormat = winston.format.printf(({ level, message, timestamp }) => {
  const time = new Date(timestamp as string).toTimeString().slice(0, 8);
  const color = LEVEL_COLORS[level] ?? '';
  return `[${time}] ${APP_LABEL}  ${color}${level}${RESET}  ${message}`;
});

const isProduction = process.env.NODE_ENV === 'production';

// Email addresses (users' Gmail addresses, personal senders) must never reach
// log files or the hosted log tail. Keep the first character and the domain so
// a bank sender like alerts@bank.com stays recognisable as "a***@bank.com".
const EMAIL_RE = /\b([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;

export function redactEmails(text: string): string {
  return text.replace(EMAIL_RE, '$1***@$2');
}

const redactPii = winston.format((info) => {
  if (typeof info.message === 'string') info.message = redactEmails(info.message);
  if (typeof info.stack === 'string') info.stack = redactEmails(info.stack);
  return info;
});

const logger = winston.createLogger({
  level: isProduction ? 'info' : 'debug',
  format: winston.format.combine(
    winston.format.errors({ stack: true }),
    redactPii(),
    winston.format.timestamp(),
    winston.format.json(),
  ),
  transports: [
    // Always log to stdout so docker logs / hosted platform log tails work
    new winston.transports.Console({
      format: winston.format.combine(winston.format.timestamp(), consoleFormat),
    }),
    // File transports for local dev convenience (gitignored)
    new winston.transports.File({ filename: path.join('logs', 'error.log'), level: 'error' }),
    new winston.transports.File({ filename: path.join('logs', 'combined.log') }),
  ],
});

export default logger;
