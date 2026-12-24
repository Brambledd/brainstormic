import { join } from 'node:path';

// 新增平台只需在这里加一项，并在 electron-builder.yml 补充该平台的打包配置。
export const targets = {
  'win32-x64': {
    platform: 'WINDOWS', arch: 'x64',
    formats: ['nsis', 'zip'],
    nodeBinary: 'node-win-x64/bin/node.exe',
    tsnet: 'windows-amd64',
    exe: '.exe',
    unpacked: 'win-unpacked/Stormic.exe',
    archive: version => `Stormic-${version}-win-x64.zip`,
    installer: version => `Stormic-Setup-${version}-x64.exe`,
  },
  'darwin-arm64': mac('arm64', 'node-bin-darwin-arm64/bin/node', 'mac-arm64'),
  'darwin-x64': mac('x64', 'node-darwin-x64/bin/node', 'mac'),
};

function mac(arch, nodeBinary, dir) {
  return {
    platform: 'MAC', arch,
    // macOS 26 会把下载的未公证 dmg 报告为已损坏，zip 则可以由用户放行。
    formats: ['zip'],
    nodeBinary,
    tsnet: 'darwin-' + arch,
    exe: '',
    unpacked: dir + '/Stormic.app/Contents/MacOS/Stormic',
    archive: version => `Stormic-${version}-mac-${arch}.zip`,
  };
}

export function hostTarget(platform = process.platform, arch = process.arch) {
  const target = targets[platform + '-' + arch];
  if (!target) throw Error('桌面版目前支持 Windows x64 和 macOS（arm64、x64）');
  return target;
}

export function resourcesDir(appOutDir, platformName) {
  return platformName === 'darwin'
    ? join(appOutDir, 'Stormic.app/Contents/Resources')
    : join(appOutDir, 'resources');
}
