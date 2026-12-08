/**
 * Connector credentials (docs/remote-bots.md, "Paired bot management"): the
 * controller makes the credential, the Host stores only its digest. The
 * credential is `pa1_` + unpadded base64url of 32 random bytes; the digest is
 * the lowercase SHA-256 hex of the whole credential. Remote Web shows it
 * once and never stores it.
 */

export const CONNECTOR_CREDENTIAL_PREFIX = 'pa1_';

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function createConnectorCredential(
  random: (bytes: Uint8Array) => Uint8Array = bytes => crypto.getRandomValues(bytes),
): Promise<{ credential: string; digest: string }> {
  const credential = `${CONNECTOR_CREDENTIAL_PREFIX}${base64Url(random(new Uint8Array(32)))}`;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential)));
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  return { credential, digest };
}
