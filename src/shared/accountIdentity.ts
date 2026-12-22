import { isPlainObject } from "./backupInspect";
import type { RemoteOpenAIAccount } from "./types";

export function emailKey(email: string): string {
  return email.trim().toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

export function extractRemoteAccountEmails(account: RemoteOpenAIAccount): Set<string> {
  const emails = new Set<string>();
  for (const entry of [account, account.extra, account.credentials]) {
    if (isPlainObject(entry) && typeof entry.email === "string" && entry.email.trim()) {
      emails.add(emailKey(entry.email));
    }
  }
  return emails;
}

export function getRemoteAccountDisplayEmail(account: RemoteOpenAIAccount): string {
  for (const entry of [account.extra, account.credentials, account]) {
    if (isPlainObject(entry) && typeof entry.email === "string" && entry.email.trim()) {
      return entry.email.trim();
    }
  }
  return "";
}


// A missing email is inconclusive; multiple distinct addresses cannot verify one owner.
export function hasEmailMismatch(emails: ReadonlySet<string>, key: string): boolean {
  return emails.size > 0 && (emails.size !== 1 || !emails.has(key));
}
