import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

export interface Signer {
  keyId: string;
  publicKeyB64: string;
  sign(body: string): string;
}

/** Ed25519 signer for API responses, so clients can prove what the indexer told them. */
export function createSigner(pkcs8B64?: string): Signer {
  let priv: KeyObject;
  let pub: KeyObject;
  if (pkcs8B64) {
    priv = createPrivateKey({ key: Buffer.from(pkcs8B64, "base64"), format: "der", type: "pkcs8" });
    pub = createPublicKey(priv);
  } else {
    ({ privateKey: priv, publicKey: pub } = generateKeyPairSync("ed25519"));
  }
  const der = pub.export({ format: "der", type: "spki" });
  return {
    keyId: createHash("sha256").update(der).digest("hex").slice(0, 16),
    publicKeyB64: der.toString("base64"),
    sign: (body) => sign(null, createHash("sha256").update(body).digest(), priv).toString("base64"),
  };
}

export function verifySignature(publicKeyB64: string, body: string, signatureB64: string): boolean {
  const pub = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
  return verify(null, createHash("sha256").update(body).digest(), pub, Buffer.from(signatureB64, "base64"));
}
