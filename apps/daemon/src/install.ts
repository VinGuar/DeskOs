import { OsKeychain } from "@deskos/keychain";

/** This install's keychain. DESKOS_KEYCHAIN_SERVICE keeps dev and smoke runs away from the real entries. */
export function installKeychain(): OsKeychain {
  const service = process.env.DESKOS_KEYCHAIN_SERVICE;
  return new OsKeychain(service ? { service } : {});
}
