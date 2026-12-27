const getErrorText = (error: Error, seen: Error[] = []): string => {
  const text = error.stack ?? error.message;
  return error.cause instanceof Error && !seen.includes(error)
    ? `${text}\n[cause]: ${getErrorText(error.cause, [...seen, error])}`
    : text;
};

// Escape control chars: newlines become a visible "\n" and other control bytes become "\xNN".
// https://cwe.mitre.org/data/definitions/117.html
export function sanitizeLog(value: unknown): string {
  const str = value instanceof Error ? getErrorText(value) : String(value);
  const CONTROL_CHAR = /\p{Cc}/gu;
  return str.replace(CONTROL_CHAR, (char) =>
    char === '\n' ? '\\n' : `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`,
  );
}
