// Verifies a Tauri updater signature over the exact bytes of a file.
//
// Tauri signs updater artifacts with the minisign format. plugins.updater.pubkey is the base64
// encoding of a two-line minisign public-key file:
//   untrusted comment: minisign public key: <key id>
//   <base64 of the 42-byte public key: "Ed" | key id (8 bytes) | Ed25519 key (32 bytes)>
// A signature is the base64 encoding of four lines:
//   untrusted comment: ...
//   <base64 of the 74-byte signature blob: "ED" (prehashed) or "Ed" (legacy) | key id | signature>
//   trusted comment: <tab-separated key:value fields>
//   <base64 of the 64-byte global Ed25519 signature>
//
// Prehashed signatures cover BLAKE2b-512(file bytes); legacy signatures cover the bytes directly.
// The global signature covers the 64-byte signature followed by the trusted comment text. This is
// the same check tauri-plugin-updater performs with the minisign-verify crate, plus exact
// file:/version: field matching for releases.
//
// Usage:
//   node scripts/verify-update-signature.mjs --public-key <base64> --file <path> \
//       --signature <base64> [--file-name <name>] [--version <version>] [--require-signed-version]
//   node scripts/verify-update-signature.mjs --public-key <base64> --check-public-key
//
// Use --signature-file <path> instead of --signature to read the .sig file. Exit code 0 means the
// bytes, key id, signature, global signature and requested trusted-comment fields all match.
// Errors are one safe line on stderr; the public key and signature are never printed.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const USAGE =
  "usage: node scripts/verify-update-signature.mjs --public-key <base64> " +
  "(--check-public-key | --file <path> (--signature <base64> | --signature-file <path>) " +
  "[--file-name <name>] [--version <version>] [--require-signed-version])";

function fail(message) {
  process.stderr.write(`update signature check failed: ${message}\n`);
  process.exit(1);
}

function readUtf8(buffer, what) {
  const text = buffer.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buffer)) fail(`${what} is not valid UTF-8`);
  return text;
}

function decodeBase64(value, what) {
  if (typeof value !== "string") fail(`${what} is missing`);
  const text = value.trim();
  if (!text) fail(`${what} is empty`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) {
    fail(`${what} is not canonical base64`);
  }
  const buffer = Buffer.from(text, "base64");
  if (buffer.toString("base64") !== text) fail(`${what} is not canonical base64`);
  return buffer;
}

function makePublicKey(raw) {
  // SubjectPublicKeyInfo prefix for an Ed25519 public key (RFC 8410).
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  try {
    return createPublicKey({ key: Buffer.concat([prefix, raw]), format: "der", type: "spki" });
  } catch {
    fail("public key is not a usable Ed25519 key");
  }
}

function parsePublicKey(configValue) {
  const decoded = decodeBase64(configValue, "plugins.updater.pubkey");
  const text = readUtf8(decoded, "plugins.updater.pubkey");
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length !== 2) {
    fail("plugins.updater.pubkey must decode to an untrusted comment line and one key line");
  }
  if (!lines[0].startsWith("untrusted comment: ")) {
    fail("plugins.updater.pubkey has no 'untrusted comment: ' line");
  }
  const blob = decodeBase64(lines[1], "public key blob");
  if (blob.length !== 42) fail("public key blob must be 42 bytes");
  const algorithm = blob.subarray(0, 2).toString("latin1");
  if (algorithm !== "Ed" && algorithm !== "ED") {
    fail("public key blob has an unsupported algorithm");
  }
  const keyId = blob.subarray(2, 10);
  const key = blob.subarray(10);
  return { keyId, keyObject: makePublicKey(key) };
}

function parseSignature(signatureValue) {
  const decoded = decodeBase64(signatureValue, "signature");
  const text = readUtf8(decoded, "signature");
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length !== 4) fail("signature must contain exactly four minisign lines");
  if (!lines[0].startsWith("untrusted comment: ")) {
    fail("signature has no 'untrusted comment: ' line");
  }
  const blob = decodeBase64(lines[1], "signature blob");
  if (blob.length !== 74) fail("signature blob must be 74 bytes");
  if (!lines[2].startsWith("trusted comment: ")) {
    fail("signature has no 'trusted comment: ' line");
  }
  const global = decodeBase64(lines[3], "global signature");
  if (global.length !== 64) fail("global signature must be 64 bytes");
  const algorithm = blob.subarray(0, 2).toString("latin1");
  if (algorithm !== "Ed" && algorithm !== "ED") {
    fail("signature blob has an unsupported algorithm");
  }
  return {
    algorithm,
    keyId: blob.subarray(2, 10),
    signature: blob.subarray(10),
    trustedComment: lines[2].slice("trusted comment: ".length),
    global,
  };
}

function readTrustedFields(comment) {
  const fields = new Map();
  for (const field of comment.split("\t")) {
    const colon = field.indexOf(":");
    if (colon <= 0) fail("trusted comment has a malformed field");
    const name = field.slice(0, colon);
    const value = field.slice(colon + 1);
    if (fields.has(name)) fail(`trusted comment repeats the ${name}: field`);
    fields.set(name, value);
  }
  const timestamp = fields.get("timestamp");
  if (timestamp !== undefined && !/^[0-9]{1,12}$/.test(timestamp)) {
    fail("trusted comment has a malformed timestamp: field");
  }
  return fields;
}

const args = process.argv.slice(2);
const options = { checkPublicKey: false, requireSignedVersion: false };
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  const takeValue = () => {
    if (index + 1 >= args.length) fail(`${argument} needs a value`);
    return args[++index];
  };
  if (argument === "--public-key") options.publicKey = takeValue();
  else if (argument === "--file") options.file = takeValue();
  else if (argument === "--signature") options.signature = takeValue();
  else if (argument === "--signature-file") options.signatureFile = takeValue();
  else if (argument === "--file-name") options.fileName = takeValue();
  else if (argument === "--version") options.version = takeValue();
  else if (argument === "--require-signed-version") options.requireSignedVersion = true;
  else if (argument === "--check-public-key") options.checkPublicKey = true;
  else if (argument === "--help" || argument === "-h") {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  } else {
    fail(`unknown argument ${argument}`);
  }
}

if (!options.publicKey) fail("--public-key is required");
const publicKey = parsePublicKey(options.publicKey);

if (options.checkPublicKey) {
  if (
    options.file !== undefined ||
    options.signature !== undefined ||
    options.signatureFile !== undefined ||
    options.fileName !== undefined ||
    options.version !== undefined ||
    options.requireSignedVersion
  ) {
    fail("--check-public-key cannot be combined with artifact options");
  }
  process.exit(0);
}

if (!options.file) fail("--file is required");
if ((options.signature === undefined) === (options.signatureFile === undefined)) {
  fail("pass exactly one of --signature or --signature-file");
}
if (options.fileName !== undefined && options.fileName === "") fail("--file-name cannot be empty");
if (options.version !== undefined && options.version === "") fail("--version cannot be empty");

let signatureValue = options.signature;
if (options.signatureFile !== undefined) {
  try {
    signatureValue = readFileSync(options.signatureFile, "utf8");
  } catch (error) {
    fail(`cannot read the signature file (${error.code ?? "read error"})`);
  }
}
const signature = parseSignature(signatureValue);

if (!signature.keyId.equals(publicKey.keyId)) {
  fail("signature was made by a different key than plugins.updater.pubkey");
}

let data;
try {
  data = readFileSync(options.file);
} catch (error) {
  fail(`cannot read the file (${error.code ?? "read error"})`);
}
if (signature.algorithm === "ED") {
  try {
    data = createHash("blake2b512").update(data).digest();
  } catch {
    fail("this Node.js build does not provide BLAKE2b-512");
  }
}

let valid = false;
try {
  valid = verify(null, data, publicKey.keyObject, signature.signature);
} catch {
  fail("the signature is not a valid Ed25519 signature");
}
if (!valid) fail("signature does not match the file bytes");

const globalData = Buffer.concat([signature.signature, Buffer.from(signature.trustedComment, "utf8")]);
try {
  valid = verify(null, globalData, publicKey.keyObject, signature.global);
} catch {
  fail("the global signature is not a valid Ed25519 signature");
}
if (!valid) fail("trusted comment is not covered by a valid global signature");

// The trusted comment is attacker-controlled until the global signature above has passed.
const fields = readTrustedFields(signature.trustedComment);
const signedFile = fields.get("file");
const signedVersion = fields.get("version");

if (options.fileName !== undefined) {
  if (signedFile === undefined) fail("trusted comment has no file: field");
  if (signedFile !== options.fileName) fail("signature is for a different file");
}
if (options.requireSignedVersion && !signedVersion) {
  fail(
    signedVersion === undefined
      ? "trusted comment has no version: field but requireSignedVersion is enabled"
      : "trusted comment has an empty version: field",
  );
}
if (options.version !== undefined) {
  if (signedVersion === undefined) fail("trusted comment has no version: field");
  if (signedVersion !== options.version) fail("signature is for a different version");
}
