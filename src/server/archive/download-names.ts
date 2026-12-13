/** "Server - recovery file.txt", safe for Content-Disposition. */
export function recoveryFileName(setName: string): string {
  const base = setName.replace(/[^\w .()-]+/g, '_').trim().slice(0, 80) || 'backup';
  return `${base} - recovery file.txt`;
}
