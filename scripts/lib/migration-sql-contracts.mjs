export const FINAL_RELEASE_TIMEOUT_PREFIX =
  "set lock_timeout = '5s';\nset statement_timeout = '120s';\n";

export const hasBoundedMigrationPrefix = (sql) =>
  String(sql || "").startsWith(FINAL_RELEASE_TIMEOUT_PREFIX);

export const extractGrantStatements = (sql) => Array.from(
  String(sql || "").matchAll(/(?:^|\n)\s*(grant\s+[\s\S]*?;)/gim),
  (match) => match[1].trim()
);

export const grantRecipients = (statement) => {
  const match = String(statement || "").match(/\bto\s+([^;]+)\s*;$/i);
  if (!match) return [];
  return match[1]
    .replace(/\s+with\s+grant\s+option\s*$/i, "")
    .split(",")
    .map((role) => role.trim().replace(/^"|"$/g, "").toLowerCase())
    .filter(Boolean);
};

export const hasBrowserGrantRecipient = (statement) => {
  const recipients = grantRecipients(statement);
  return (
    recipients.includes("anon") ||
    recipients.includes("authenticated") ||
    recipients.includes("public")
  );
};
