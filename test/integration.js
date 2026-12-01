const path = require('path');
const { tests } = require('@iobroker/testing');
const nodeCrypto = require('node:crypto');
const { expect } = require('chai');

const MAC_ID = 'aabbccddeeff';

// Router on a closed local port: the config is valid, the SSH connection fails
const BASE_NATIVE = {
    asus_ip: '127.0.0.1',
    asus_user: 'admin',
    ssh_port: '1',
    keyfile: '',
    interval: '15000',
    active_interval: '180000',
    devices: [{ name: 'Handy', mac: 'AA:BB:CC:DD:EE:FF', active: true }],
};

// The harness helpers (changeAdapterConfig, encryptValue, getAdapterConfig) use the legacy XOR
// encryption. js-controller and admin use AES with a current secret, so these helpers work on
// the raw instance object instead.
async function getSecret(harness) {
    return (await harness.objects.getObjectAsync('system.config')).native.secret;
}

function aesEncrypt(secret, value) {
    const iv = nodeCrypto.randomBytes(16);
    const cipher = nodeCrypto.createCipheriv('aes-192-cbc', Buffer.from(secret, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
    return `$/aes-192-cbc:${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

function aesDecrypt(secret, value) {
    const [, iv, encrypted] = value.split(':', 3);
    const decipher = nodeCrypto.createDecipheriv('aes-192-cbc', Buffer.from(secret, 'hex'), Buffer.from(iv, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, 'hex')), decipher.final()]).toString();
}

async function setRawNative(harness, native) {
    const id = 'system.adapter.asuswrt.0';
    const obj = await harness.objects.getObjectAsync(id);
    obj.native = { ...obj.native, ...native };
    await harness.objects.setObjectAsync(id, obj);
}

async function getRawNative(harness) {
    return (await harness.objects.getObjectAsync('system.adapter.asuswrt.0')).native;
}

async function waitFor(check, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await check()) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('Timed out waiting for condition');
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    // Allow exit code 11 (adapter cannot connect) since we don't have a real router in tests
    allowedExitCodes: [11],

    // Define additional adapter-specific tests
    defineAdditionalTests({ suite }) {
        suite('Adapter startup', getHarness => {
            it('Should start the adapter without crashing', async function () {
                this.timeout(10000);
                const harness = getHarness();

                // Start adapter - it will attempt to connect but that's expected to fail in test environment
                await harness.startAdapterAndWait();

                // Check that adapter object exists
                const adapterObject = await harness.objects.getObjectAsync('system.adapter.asuswrt.0');
                expect(adapterObject).to.exist;
                expect(adapterObject.common.name).to.equal('asuswrt');
            });
        });

        suite('Adapter configuration', getHarness => {
            it('Should have correct default configuration', async function () {
                this.timeout(5000);
                const harness = getHarness();

                // Check native configuration structure
                const adapterObject = await harness.objects.getObjectAsync('system.adapter.asuswrt.0');
                expect(adapterObject.native).to.have.property('asus_ip');
                expect(adapterObject.native).to.have.property('asus_user');
                expect(adapterObject.native).to.have.property('asus_pw');
                expect(adapterObject.native).to.have.property('interval');
                expect(adapterObject.native).to.have.property('ssh_port');
                expect(adapterObject.native).to.have.property('keyfile');
            });
        });

        suite('Upgrade from 1.0.1: existing device objects', getHarness => {
            it('Should keep the state objects of a configured device instead of recreating them', async function () {
                this.timeout(30000);
                const harness = getHarness();

                // A state as created by 1.0.1: no parent device object, native.mac without colons
                await harness.objects.setObjectAsync(`asuswrt.0.${MAC_ID}.active`, {
                    type: 'state',
                    common: { name: 'Handy', type: 'boolean', role: 'value', read: true, write: false },
                    native: { mac: MAC_ID, marker: 'created-by-1.0.1' },
                });

                const secret = await getSecret(harness);
                const encryptedPw = aesEncrypt(secret, 'secret');
                await setRawNative(harness, { ...BASE_NATIVE, asus_pw: encryptedPw });
                await harness.startAdapterAndWait();

                // syncConfig is done once the missing device object exists
                await waitFor(async () => !!(await harness.objects.getObjectAsync(`asuswrt.0.${MAC_ID}`)));

                const state = await harness.objects.getObjectAsync(`asuswrt.0.${MAC_ID}.active`);
                expect(state, 'state object was deleted').to.exist;
                expect(state.native.marker, 'state object was recreated').to.equal('created-by-1.0.1');

                const ip = await harness.objects.getObjectAsync(`asuswrt.0.${MAC_ID}.ip_address`);
                expect(ip, 'missing state was not created').to.exist;

                // an AES encrypted password must stay as it is
                expect((await getRawNative(harness)).asus_pw).to.equal(encryptedPw);
            });
        });

        suite('Upgrade from 1.0.1: plain text password', getHarness => {
            it('Should encrypt a password stored in plain text', async function () {
                this.timeout(30000);
                const harness = getHarness();

                // 1.0.1 stored the password unencrypted
                await setRawNative(harness, { ...BASE_NATIVE, asus_pw: 'plain-secret' });
                await harness.startAdapterAndWait();

                let stored;
                await waitFor(async () => {
                    stored = (await getRawNative(harness)).asus_pw;
                    return stored !== 'plain-secret';
                });

                expect(stored.startsWith('$/aes-192-cbc:'), 'password was not encrypted').to.equal(true);
                expect(aesDecrypt(await getSecret(harness), stored)).to.equal('plain-secret');
            });
        });
    },
});
