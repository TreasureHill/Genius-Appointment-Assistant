// The words of the installation status on the Clients page (W9), for the
// client types on screen. A builder lot's system is installed by us; a custom
// client's own system is connected and tested (the contract page's "Connect
// & test"). With both types on screen, the words name both. The statuses
// stay the same (alarm.installationStatus: pending | scheduled | installed).
// Plain module (no React): loaded by the tests.

const count = (n, one, many) => `${Number(n) || 0} ${n === 1 ? one : many}`;

const WORDS = {
  lot: {
    done: 'Installed',
    waiting: 'Awaiting install',
    filterLabel: 'Installation',
    options: [
      ['', 'Installation: any'],
      ['pending', 'Not installed'],
      ['scheduled', 'Install scheduled'],
      ['installed', 'Installed'],
    ],
    scheduled: (n) => `+ ${count(n, 'install', 'installs')} scheduled`,
    doneTitle: 'Systems marked installed. Click to list them.',
    waitingTitle: 'Not installed and no install scheduled. Click to list them. Scheduled installs are counted in the hint.',
  },
  custom: {
    done: 'Connected',
    waiting: 'Awaiting connection',
    filterLabel: 'Connection',
    options: [
      ['', 'Connection: any'],
      ['pending', 'Not connected'],
      ['scheduled', 'Test scheduled'],
      ['installed', 'Connected'],
    ],
    scheduled: (n) => `+ ${count(n, 'test', 'tests')} scheduled`,
    doneTitle: 'Systems connected and tested. Click to list them.',
    waitingTitle: 'Not connected and no test scheduled. Click to list them. Scheduled tests are counted in the hint.',
  },
  both: {
    done: 'Installed or connected',
    waiting: 'Awaiting install or connection',
    filterLabel: 'Installation or connection',
    options: [
      ['', 'Install or connection: any'],
      ['pending', 'Not installed or connected'],
      ['scheduled', 'Install or test scheduled'],
      ['installed', 'Installed or connected'],
    ],
    scheduled: (n) => `+ ${Number(n) || 0} scheduled`,
    doneTitle: 'Builder lots with the system installed and custom clients with their system connected and tested. Click to list them.',
    waitingTitle: 'Not installed or connected, with nothing scheduled. Click to list them. Scheduled installs and tests are counted in the hint.',
  },
};

/** The words for a client-type filter value ('' | 'lot' | 'custom'). */
export function installWords(clientType) {
  return WORDS[clientType === 'lot' || clientType === 'custom' ? clientType : 'both'];
}
