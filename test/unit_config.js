const { expect } = require('chai');
const { normalizeMac, isEncryptedValue, findPlaintextSecrets } = require('../lib/config');

describe('Config helpers', () => {
    describe('normalizeMac', () => {
        it('should normalize the config format with colons', () => {
            expect(normalizeMac('AA:BB:CC:DD:EE:FF')).to.equal('aabbccddeeff');
        });

        it('should accept dashes as separator', () => {
            expect(normalizeMac('aa-bb-cc-dd-ee-ff')).to.equal('aabbccddeeff');
        });

        it('should accept the object ID format stored in native.mac', () => {
            expect(normalizeMac('aabbccddeeff')).to.equal('aabbccddeeff');
        });

        it('should match config MAC and native.mac of the same device', () => {
            expect(normalizeMac('04:D9:F5:12:34:56')).to.equal(normalizeMac('04d9f5123456'));
        });

        it('should reject invalid values', () => {
            expect(normalizeMac('')).to.equal(null);
            expect(normalizeMac('AA:BB:CC:DD:EE')).to.equal(null);
            expect(normalizeMac('GG:BB:CC:DD:EE:FF')).to.equal(null);
            expect(normalizeMac(undefined)).to.equal(null);
        });
    });

    describe('findPlaintextSecrets', () => {
        const attrs = ['asus_pw', 'keyfile_passphrase'];

        it('should find a plain text password', () => {
            expect(findPlaintextSecrets({ asus_pw: 'secret', keyfile_passphrase: '' }, attrs)).to.deep.equal({
                asus_pw: 'secret',
            });
        });

        it('should ignore encrypted and empty values', () => {
            const native = { asus_pw: '$/aes-192-cbc:0011:2233', keyfile_passphrase: '' };
            expect(findPlaintextSecrets(native, attrs)).to.deep.equal({});
            expect(isEncryptedValue(native.asus_pw)).to.equal(true);
        });

        it('should handle a missing native', () => {
            expect(findPlaintextSecrets(undefined, attrs)).to.deep.equal({});
        });
    });
});
