/** One diagnostic line, built from parts without an extra separator. */
export function line(...parts: string[]): string {
  return `${parts.join("")}\n`;
}
