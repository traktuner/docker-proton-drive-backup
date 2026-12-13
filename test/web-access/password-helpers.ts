import { credentialFingerprint, type AuthConfigOk } from '@/server/auth-config';
export { checkBasicHeader, checkPassword, loginRetryAfterMs, recordLoginResult } from '@/server/web-auth';
export const credentialFingerprintOf = (c: AuthConfigOk) => credentialFingerprint(c, 'password');
