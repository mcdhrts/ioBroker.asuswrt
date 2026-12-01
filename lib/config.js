'use strict';

/** Prefix of values encrypted by js-controller with a current (AES) system secret */
const ENCRYPTED_PREFIX = '$/aes-192-cbc:';

/**
 * Normalizes a MAC address to the form used for object IDs (12 lowercase hex digits).
 * Accepts `aa:bb:cc:dd:ee:ff`, `AA-BB-CC-DD-EE-FF` and `aabbccddeeff`.
 *
 * @param {unknown} mac - The MAC address as entered in the config or stored in `native.mac`
 * @returns {string | null} The normalized MAC, or null if it is no valid MAC address
 */
function normalizeMac(mac) {
    if (typeof mac !== 'string') {
        return null;
    }
    const trimmed = mac.trim();
    if (!/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(trimmed) && !/^[0-9a-fA-F]{12}$/.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/[:-]/g, '').toLowerCase();
}

/**
 * Checks whether a stored config value is encrypted with a current system secret.
 *
 * @param {unknown} value - The raw value from the instance object
 * @returns {boolean} True if the value carries the AES prefix
 */
function isEncryptedValue(value) {
    return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

/**
 * Finds attributes that should be encrypted but are stored in plain text
 * (written by adapter versions before `encryptedNative` was introduced).
 *
 * @param {Record<string, unknown> | undefined} native - The raw `native` of the instance object
 * @param {string[]} attrs - The attributes listed in `encryptedNative`
 * @returns {Record<string, string>} The plain text values by attribute
 */
function findPlaintextSecrets(native, attrs) {
    const result = {};
    if (!native) {
        return result;
    }
    for (const attr of attrs) {
        const value = native[attr];
        if (typeof value === 'string' && value !== '' && !isEncryptedValue(value)) {
            result[attr] = value;
        }
    }
    return result;
}

module.exports = {
    ENCRYPTED_PREFIX,
    normalizeMac,
    isEncryptedValue,
    findPlaintextSecrets,
};
