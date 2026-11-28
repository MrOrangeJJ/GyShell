import {
  resolveGpuDisplayName,
  resolveMonitorGpuEntries,
  resolvePrimaryDisk,
  resolveProcessDisplayName,
} from './monitorData'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

runCase('resolvePrimaryDisk prefers the system drive for windows snapshots', () => {
  const disk = resolvePrimaryDisk({
    system: { platform: 'windows' },
    disks: [
      { mountPoint: 'F:\\', filesystem: 'NTFS', totalBytes: 1, usedBytes: 1, availableBytes: 0, usagePercent: 99.6 },
      { mountPoint: 'D:\\', filesystem: 'NTFS', totalBytes: 1, usedBytes: 1, availableBytes: 0, usagePercent: 91.4 },
      { mountPoint: 'C:\\', filesystem: 'NTFS', totalBytes: 1, usedBytes: 1, availableBytes: 0, usagePercent: 91.2 },
    ],
  } as any)

  assertEqual(disk?.mountPoint, 'C:\\', 'windows compact disk should prefer C drive')
})

runCase('resolvePrimaryDisk prefers the data volume for darwin snapshots', () => {
  const disk = resolvePrimaryDisk({
    system: { platform: 'darwin' },
    disks: [
      { mountPoint: '/Volumes/Backup', filesystem: 'apfs', totalBytes: 1, usedBytes: 1, availableBytes: 0, usagePercent: 20 },
      { mountPoint: '/', filesystem: 'apfs', totalBytes: 1, usedBytes: 1, availableBytes: 0, usagePercent: 10 },
      { mountPoint: '/System/Volumes/Data', filesystem: 'apfs', totalBytes: 1, usedBytes: 1, availableBytes: 0, usagePercent: 64 },
    ],
  } as any)

  assertEqual(disk?.mountPoint, '/System/Volumes/Data', 'mac compact disk should prefer the data volume')
})

runCase('resolveProcessDisplayName keeps plain linux and windows executable names', () => {
  assertEqual(resolveProcessDisplayName({ name: 'sshd', command: '/usr/sbin/sshd -D' }), 'sshd', 'linux comm')
  assertEqual(resolveProcessDisplayName({ name: 'chrome' }), 'chrome', 'windows process name without command')
  assertEqual(
    resolveProcessDisplayName({ name: 'kworker/0:1-events', command: '[kworker/0:1-events]' }),
    'kworker/0:1-events',
    'kernel thread names containing slashes are not paths'
  )
})

runCase('resolveProcessDisplayName keeps the executable names macOS samples report', () => {
  assertEqual(
    resolveProcessDisplayName({
      name: 'DeepSeek Harness Helper (Renderer)',
      command:
        '/Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper (Renderer).app/Contents/MacOS/DeepSeek Harness Helper (Renderer) --type=renderer',
    }),
    'DeepSeek Harness Helper (Renderer)',
    'full executable names (with spaces) are used as reported'
  )
})

runCase('resolveProcessDisplayName recovers a cut macOS path without reading arguments as the name', () => {
  assertEqual(
    resolveProcessDisplayName({
      name: '/System/Library/',
      command: '/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon',
    }),
    'WindowServer',
    'the path ends at the first whitespace past the cut'
  )
  assertEqual(
    resolveProcessDisplayName({
      name: '/System/Library/',
      command:
        '/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine',
    }),
    'com.apple.Virtualization.VirtualMachine',
    'a command without arguments is the path'
  )
  assertEqual(
    resolveProcessDisplayName({ name: '/usr/local/bin/n', command: '/usr/local/bin/node server.js --port 3000' }),
    'node',
    'plain arguments never become part of the name'
  )
  assertEqual(
    resolveProcessDisplayName({
      name: '/Applications/Vi',
      command: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron serve --x',
    }),
    'Visual',
    'a path with spaces is cut at its first space rather than guessed (backends report full names)'
  )
  assertEqual(
    resolveProcessDisplayName({ name: '/sbin/launchd', command: '/sbin/launchd' }),
    'launchd',
    'untruncated paths use their basename'
  )
  assertEqual(
    resolveProcessDisplayName({ name: '/usr/libexec/sto', command: 'unrelated command' }),
    '/usr/libexec/sto',
    'a command that does not start with the cut path keeps the raw name'
  )
  assertEqual(resolveProcessDisplayName({ name: '/usr/libexec/sto' }), '/usr/libexec/sto', 'no command keeps the raw name')
  assertEqual(resolveProcessDisplayName({ name: '', command: '' }), '', 'empty process stays empty')
})

runCase('GPUs keep their snapshot position and unnamed devices are numbered from it', () => {
  const gpus = resolveMonitorGpuEntries([
    { utilizationPercent: 1, memoryUsedMiB: 0, memoryTotalMiB: 0 },
    { name: 'RTX 4090', utilizationPercent: 2, memoryUsedMiB: 0, memoryTotalMiB: 0 },
    { name: '   ', utilizationPercent: 3, memoryUsedMiB: 0, memoryTotalMiB: 0 },
  ] as any)
  assertEqual(gpus.map((gpu) => gpu.position).join(','), '0,1,2', 'positions follow snapshot order')
  assertEqual(resolveGpuDisplayName(gpus[0]), 'GPU 1', 'unnamed GPUs are numbered from 1')
  assertEqual(resolveGpuDisplayName(gpus[1]), 'RTX 4090', 'reported names are kept')
  assertEqual(resolveGpuDisplayName(gpus[2]), 'GPU 3', 'blank names fall back to the position')
  assertEqual(resolveMonitorGpuEntries(undefined).length, 0, 'missing GPU lists are empty')
})
