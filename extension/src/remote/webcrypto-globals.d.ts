// The shared protocol is typed against the browser's WebCrypto globals; map them to Node's equivalents.
type CryptoKey = import('crypto').webcrypto.CryptoKey;
type CryptoKeyPair = import('crypto').webcrypto.CryptoKeyPair;
type JsonWebKey = import('crypto').webcrypto.JsonWebKey;
