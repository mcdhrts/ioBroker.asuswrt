/*
 *      ioBroker ASUSWRT Adapter
 */

'use strict';

//SSH2
const Client = require('ssh2').Client;
let conn = null;

//OTHER
const utils = require('@iobroker/adapter-core');
const deviceCommand = 'PATH=$PATH:/bin:/usr/sbin:/sbin && ip neigh';
const fs = require('node:fs');
const { parseNeighborOutput } = require('./lib/parsing');
const { normalizeMac, isEncryptedValue, findPlaintextSecrets } = require('./lib/config');

//Maybe in future releases
//const clearIPCacheCommand = 'ip -s -s neigh flush all';

let timer = null;
let stopTimer = null;
let isStopping = false;
let stopExecute = false;
let lastTimeUpdateDevices = 0;
const host = '';
let useKeyFile = false;

let adapter;
function startAdapter(options) {
    options = options || {};
    Object.assign(options, {
        name: 'asuswrt',

        ready: function () {
            main().catch(e => adapter.log.error(`Startup failed: ${e.message}`));
        },

        unload: function (callback) {
            if (timer) {
                clearInterval(timer);
                timer = 0;
            }
            if (conn) {
                conn.removeAllListeners();
                conn.end();
                conn = null;
            }
            isStopping = true;
            callback && callback();
        },

        objectChange: function (id, obj) {
            adapter.log.info(`objectChange ${id} ${JSON.stringify(obj)}`);
        },
    });

    adapter = new utils.Adapter(options);
    return adapter;
}

function stop() {
    if (stopTimer) {
        adapter.clearTimeout(stopTimer);
    }

    // Stop only if schedule mode
    if (adapter.common && adapter.common.mode == 'schedule') {
        stopTimer = adapter.setTimeout(function () {
            stopTimer = null;
            if (timer) {
                clearInterval(timer);
            }
            isStopping = true;
            adapter.stop();
        }, 30000);
    }
}

process.on('SIGINT', function () {
    if (timer) {
        clearTimeout(timer);
    }
});

const DEVICE_STATES = [
    { id: 'last_time_seen_active', type: 'string', def: '-', desc: 'last update' },
    { id: 'ip_address', type: 'string', def: '', desc: 'Last known IP Address' },
    { id: 'mac', type: 'string', def: null, desc: 'MAC address' },
    { id: 'last_status', type: 'string', def: '', desc: 'last known status' },
    { id: 'active', type: 'boolean', def: false, desc: 'Device Active' },
];

/**
 * Creates the device object and its states. Existing objects are left untouched,
 * so this also completes devices created by older versions.
 *
 * @param {string} name - Device name from the config
 * @param {string} mac - MAC address from the config
 */
async function createDevice(name, mac) {
    const id = normalizeMac(mac);

    await adapter.setObjectNotExistsAsync(id, {
        type: 'device',
        common: {
            name: name || mac,
        },
        native: {
            mac: mac,
        },
    });

    for (const state of DEVICE_STATES) {
        await adapter.setObjectNotExistsAsync(`${id}.${state.id}`, {
            type: 'state',
            common: {
                name: name || mac,
                def: state.def === null ? mac : state.def,
                type: state.type,
                read: true,
                write: false,
                role: 'value',
                desc: state.desc,
            },
            native: {
                mac: id,
            },
        });
    }

    adapter.log.debug(`${id} generated ${mac}`);
}

function syncConfig(callback) {
    adapter.getStatesOf('', host, function (err, _states) {
        // configured devices by normalized MAC (the form used in object IDs and native.mac of the states)
        const configured = new Map();
        for (const device of adapter.config.devices || []) {
            const id = normalizeMac(device.mac);
            if (id) {
                configured.set(id, device);
            }
        }

        const tasks = [];
        const toDelete = new Set();

        for (const state of _states || []) {
            const id = normalizeMac(state.native && state.native.mac);
            if (!id) {
                adapter.log.warn(`No mac address found for ${JSON.stringify(state)}`);
                continue;
            }

            const device = configured.get(id);
            if (!device) {
                toDelete.add(id);
                continue;
            }

            const name = device.name || device.mac;
            if (state.common.name !== name) {
                tasks.push({
                    type: 'extendObject',
                    id: state._id,
                    data: { common: { name: name, read: true, write: false } },
                });
            } else if (typeof state.common.read !== 'boolean') {
                tasks.push({
                    type: 'extendObject',
                    id: state._id,
                    data: { common: { read: true, write: false } },
                });
            }
        }

        for (const id of toDelete) {
            tasks.push({ type: 'delObject', id: id });
        }

        processTasks(tasks, async function () {
            for (const device of configured.values()) {
                try {
                    await createDevice(device.name, device.mac);
                } catch (e) {
                    adapter.log.error(`Cannot create objects for ${device.mac}: ${e.message}`);
                }
            }
            callback && callback();
        });
    });
}

function processTasks(tasks, callback) {
    if (!tasks || !tasks.length) {
        callback && callback();
    } else {
        const task = tasks.shift();
        let timeout = adapter.setTimeout(function () {
            adapter.log.warn('please update js-controller to at least 1.2.0');
            timeout = null;
            processTasks(tasks, callback);
        }, 1000);

        if (task.type === 'extendObject') {
            adapter.extendObject(task.id, task.data, function (/* err */) {
                if (timeout) {
                    adapter.clearTimeout(timeout);
                    timeout = null;
                    setImmediate(processTasks, tasks, callback);
                }
            });
        } else if (task.type === 'delObject') {
            adapter.delObject(task.id, { recursive: true }, function (/* err */) {
                if (timeout) {
                    adapter.clearTimeout(timeout);
                    timeout = null;
                    setImmediate(processTasks, tasks, callback);
                }
            });
        } else {
            adapter.log.error(`Unknown task name: ${JSON.stringify(task)}`);
            if (timeout) {
                adapter.clearTimeout(timeout);
                timeout = null;
                setImmediate(processTasks, tasks, callback);
            }
        }
    }
}

function getActualDateTime() {
    const today = new Date();
    let hh = today.getHours();
    let mm = today.getMinutes();
    let ss = today.getSeconds();
    const year = today.getFullYear();
    const month = today.getMonth() + 1;
    const day = today.getDate();

    if (hh < 10) {
        hh = `0${hh}`;
    }

    if (mm < 10) {
        mm = `0${mm}`;
    }

    if (ss < 10) {
        ss = `0${ss}`;
    }

    const returntext = `${year}.${month}.${day} ${hh}:${mm}:${ss}`;

    return returntext;
}

function setDeviceActive(mac, macArray, arraystdout) {
    if (macArray.indexOf(mac) != -1) {
        const realmac = arraystdout[4];
        const ip_address = arraystdout[0];
        const actualstatus = arraystdout[5];
        const lastupdate = getActualDateTime();

        adapter.setState(`${mac}.last_time_seen_active`, lastupdate || '-1', true);
        adapter.setState(`${mac}.ip_address`, ip_address || 'undefined', true);
        adapter.setState(`${mac}.mac`, realmac || 'undefined', true);
        adapter.setState(`${mac}.last_status`, actualstatus || 'undefined', true);
        adapter.setState(`${mac}.active`, true, true);

        adapter.log.debug(`Device ${mac} is active`);
    }
}

function checkActiveDevices(macArray) {
    const arraylength = macArray.length;
    if (arraylength > 0) {
        for (let i = 0; i < arraylength; i++) {
            let mac = macArray[i];
            mac = mac.toLowerCase();
            checkDevice(mac);
        }
    }
}

function checkDevice(mac) {
    adapter.log.debug(`Check ${mac} if still active`);
    adapter.getState(`${mac}.active`, function (err, state) {
        if (state) {
            if (state.val == true) {
                adapter.getState(`${mac}.last_time_seen_active`, function (err, updatestate) {
                    if (updatestate) {
                        const date = new Date();
                        const timenow = date.getTime();

                        const timebefore = updatestate.lc;
                        adapter.log.debug(`Last Time Device Changed: ${timebefore}, now: ${timenow}`);
                        let timeelapsed = timenow - timebefore;
                        if (lastTimeUpdateDevices != 0 && lastTimeUpdateDevices < timenow) {
                            const timebuffer = timenow - lastTimeUpdateDevices;
                            timeelapsed = timeelapsed - timebuffer;
                        }

                        if (timeelapsed > adapter.config.active_interval) {
                            adapter.setState(`${mac}.active`, false);
                            adapter.setState(`${mac}.last_status`, 'offline');
                            adapter.log.debug(`Device ${mac} is not active anymore`);
                        }
                    }
                });
            }
        }
    });
}

function startCheckActiveDevices(hosts) {
    if (stopTimer) {
        adapter.clearTimeout(stopTimer);
    }
    adapter.log.debug('Start check if Device still active');
    if (!isStopping) {
        checkActiveDevices(hosts);
        adapter.setTimeout(function () {
            startCheckActiveDevices(hosts);
        }, 30000);
    }
}

function setLastUpdateTime() {
    const date = new Date();
    lastTimeUpdateDevices = date.getTime();
}

function createSSHConnection() {
    if (conn) {
        conn.removeAllListeners();
        conn.end();
    }
    conn = new Client();
    return conn;
}

function startUpdateDevicesSSH2(hosts) {
    conn = createSSHConnection();

    try {
        const connectionConfig = {
            host: adapter.config.asus_ip,
            port: Number(adapter.config.ssh_port),
            username: adapter.config.asus_user,
            keepaliveInterval: 60000,
            readyTimeout: 30000,
        };

        if (useKeyFile) {
            connectionConfig.privateKey = fs.readFileSync(adapter.config.keyfile);
            if (adapter.config.keyfile_passphrase != '') {
                connectionConfig.passphrase = adapter.config.keyfile_passphrase;
            }
        } else {
            connectionConfig.password = adapter.config.asus_pw;
        }

        conn.connect(connectionConfig);
    } catch (error) {
        adapter.log.error(`Failed to connect to SSH: ${error.message}`);
        stop();
        return;
    }

    conn.on('ready', function () {
        adapter.log.info('SSH Connection to Router is ready, starting Device Checking');
        stopExecute = false;
        startCommandSSH2(hosts);
    });

    conn.on('error', function (err) {
        adapter.log.error(`SSH connection error: ${err.message}`);
        stopExecute = true;
        if (!isStopping) {
            adapter.log.info('Attempting to reconnect in 90 seconds...');
            adapter.setTimeout(function () {
                restartSSH2(hosts);
            }, 90000);
        }
    });

    conn.on('close', function () {
        adapter.log.info('SSH connection closed');
        if (!isStopping && !stopExecute) {
            adapter.log.info('Connection closed unexpectedly, attempting to reconnect in 90 seconds...');
            stopExecute = true;
            adapter.setTimeout(function () {
                restartSSH2(hosts);
            }, 90000);
        }
    });

    conn.on('timeout', function () {
        adapter.log.error('SSH connection timeout');
        conn.end();
    });
}

function startCommandSSH2(hosts) {
    if (stopTimer) {
        adapter.clearTimeout(stopTimer);
    }
    if (!isStopping) {
        if (stopExecute === false) {
            updateDeviceSSH2(hosts);
            setLastUpdateTime();
            adapter.setTimeout(function () {
                startCommandSSH2(hosts);
            }, adapter.config.interval);
        }
    }
}

function updateDeviceSSH2(macArray) {
    try {
        conn.exec(deviceCommand, function (err, stream) {
            if (err) {
                throw err;
            }
            stream
                .on('data', function (data) {
                    adapter.log.debug(`STDOUT: ${data}`);
                    const devices = parseNeighborOutput(data);
                    devices.forEach(device => {
                        setDeviceActive(device.mac, macArray, device.tokens);
                    });
                })
                .stderr.on('data', function (data) {
                    adapter.log.debug(`STDERR: ${data}`);
                });
        });
    } catch (error) {
        if (String(error) === 'Error: Not connected') {
            adapter.log.error('SSH2 is not connected, try new Connection in 90s');
            stopExecute = true;
            adapter.setTimeout(function () {
                restartSSH2(macArray);
            }, 90000);
        } else {
            adapter.log.error(error);
            stopExecute = true;
        }
    }
}

function restartSSH2(hosts) {
    startUpdateDevicesSSH2(hosts);
}

function checkKeyFile(callback) {
    if (!adapter.config.keyfile || adapter.config.keyfile === '') {
        if (adapter.config.asus_pw === '') {
            adapter.log.error('No Key File and No Password set for the SSH Connection');
            return callback(new Error('No authentication method configured'));
        }
        useKeyFile = false;
        return callback(null);
    }

    fs.stat(adapter.config.keyfile, function (err) {
        if (err) {
            adapter.log.warn(`Key File ${adapter.config.keyfile} not found: ${err.message}`);
            adapter.log.info('Attempting to use password instead');
            if (adapter.config.asus_pw === '') {
                adapter.log.error('No Key File and No Password set for the SSH Connection');
                return callback(new Error('No valid authentication method'));
            }
            useKeyFile = false;
            return callback(null);
        }
        useKeyFile = true;
        callback(null);
    });
}

function getActiveDevices(hosts) {
    if (stopTimer) {
        adapter.clearTimeout(stopTimer);
    }

    if (!hosts) {
        hosts = [];
        for (let i = 0; i < adapter.config.devices.length; i++) {
            if (adapter.config.devices[i].mac.length > 11) {
                if (adapter.config.devices[i].active) {
                    const mac = normalizeMac(adapter.config.devices[i].mac);
                    if (mac) {
                        hosts.push(mac);
                    } else {
                        adapter.log.warn(`Skipping invalid MAC: ${adapter.config.devices[i].mac}`);
                    }
                }
            }
        }
    }

    if (!hosts.length) {
        adapter.log.error('No Devices to watch found or no Devices set with active');
        stop();
        return;
    }

    const checkRouterAddress = validateIPaddress(adapter.config.asus_ip) || validateHostname(adapter.config.asus_ip);
    if (!checkRouterAddress) {
        adapter.log.error(`The Server-Address ${adapter.config.asus_ip} is neither a valid IP-Address or Hostname`);
        stop();
        return;
    }

    // polling mininum 5 Seconds for SSH2
    if (adapter.config.interval < 5000) {
        adapter.config.interval = 5000;
    }

    checkKeyFile(function (err) {
        if (err) {
            stop();
            return;
        }

        adapter.setTimeout(function () {
            startUpdateDevicesSSH2(hosts);
        }, 5000);

        adapter.setTimeout(function () {
            startCheckActiveDevices(hosts);
        }, 30000);
    });
}

function validateIPaddress(inputText) {
    const ipformat =
        /^(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
    return !!inputText.match(ipformat);
}

/**
 * Validates if the input is a hostname checked by regex
 *
 * @param {string} inputText - The text to validate as a hostname
 * @returns {boolean} True if the input is a valid hostname
 */
function validateHostname(inputText) {
    const validHostnameRegex =
        /^(([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])\.)*([A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9-]*[A-Za-z0-9])$/;
    return !!inputText.match(validHostnameRegex);
}

function validateConfig() {
    const errors = [];

    // Validate IP/hostname
    if (!adapter.config.asus_ip) {
        errors.push('Router IP/hostname is required');
    } else if (!validateIPaddress(adapter.config.asus_ip) && !validateHostname(adapter.config.asus_ip)) {
        errors.push(`Invalid router address: ${adapter.config.asus_ip}`);
    }

    // Validate user
    if (!adapter.config.asus_user) {
        errors.push('Router username is required');
    }

    // Validate authentication
    if (!adapter.config.keyfile && !adapter.config.asus_pw) {
        errors.push('Either password or SSH key file must be provided');
    }

    // Validate port
    const port = parseInt(adapter.config.ssh_port, 10);
    if (isNaN(port) || port < 1 || port > 65535) {
        errors.push(`Invalid SSH port: ${adapter.config.ssh_port}`);
    }

    // Validate MAC addresses
    if (adapter.config.devices) {
        for (let idx = 0; idx < adapter.config.devices.length; idx++) {
            const device = adapter.config.devices[idx];
            if (device.mac && !normalizeMac(device.mac)) {
                errors.push(`Invalid MAC address for device ${idx + 1}: ${device.mac}`);
            }
        }
    }

    // Validate intervals
    const interval = parseInt(adapter.config.interval, 10);
    if (isNaN(interval) || interval < 5000) {
        errors.push('Polling interval must be at least 5000ms');
    }

    const activeInterval = parseInt(adapter.config.active_interval, 10);
    if (isNaN(activeInterval) || activeInterval < 60000) {
        errors.push('Active interval must be at least 60000ms');
    }

    return errors;
}

/**
 * Versions before 1.0.6 stored the password in plain text. Since `encryptedNative` was added,
 * js-controller "decrypts" such a value on start into garbage and does not migrate it on upgrade.
 * Take the plain text value and store it encrypted.
 */
async function migratePlaintextSecrets() {
    // with a legacy (non-AES) system secret encrypted values cannot be told from plain text
    if (!isEncryptedValue(adapter.encrypt('probe'))) {
        adapter.log.debug('Legacy system secret, skipping migration of plain text secrets');
        return;
    }

    const instance = await adapter.getForeignObjectAsync(`system.adapter.${adapter.namespace}`);
    const attrs = (instance && instance.encryptedNative) || [];
    const plain = findPlaintextSecrets(instance && instance.native, attrs);
    const names = Object.keys(plain);
    if (!names.length) {
        return;
    }

    Object.assign(adapter.config, plain);
    adapter.log.info(`Encrypting ${names.join(', ')}, stored in plain text by an older adapter version`);
    await adapter.updateConfig(plain);
}

async function main() {
    try {
        await migratePlaintextSecrets();
    } catch (e) {
        adapter.log.warn(`Migration of plain text secrets failed: ${e.message}`);
    }

    if (!adapter.config.devices) {
        adapter.log.info('No Devices to watch configured');
        stop();
        return;
    }

    const validationErrors = validateConfig();
    if (validationErrors.length > 0) {
        adapter.log.error('Configuration validation failed:');
        validationErrors.forEach(function (err) {
            adapter.log.error(`  - ${err}`);
        });
        stop();
        return;
    }

    adapter.config.interval = parseInt(adapter.config.interval, 10);
    adapter.config.active_interval = parseInt(adapter.config.active_interval, 10);

    // Active Intervall mininum 60 Seconds
    if (adapter.config.active_interval < 60000) {
        adapter.config.active_interval = 60000;
    }

    syncConfig(function () {
        getActiveDevices();
    });
}

// If started as allInOne/compact mode => return function to create instance
if (module && module.parent) {
    module.exports = startAdapter;
} else {
    // or start the instance directly
    startAdapter();
}
