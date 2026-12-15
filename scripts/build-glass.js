const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (process.platform !== 'darwin') throw new Error('macOS에서 네이티브 유리를 빌드해 주세요.');
const root = path.resolve(__dirname, '..');
const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
const includes = [
  process.env.NODE_INCLUDE_DIR,
  path.resolve(path.dirname(fs.realpathSync(process.execPath)), '../include/node'),
  path.join(os.homedir(), 'Library/Caches/node-gyp', process.versions.node, 'include/node'),
].filter(Boolean);
const include = includes.find(dir => fs.existsSync(path.join(dir, 'node_api.h')));
if (!include) throw new Error('node_api.h가 있는 폴더를 NODE_INCLUDE_DIR로 지정해 주세요.');

const output = path.join(root, 'build');
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(output, 'glass-'));
try {
  const binary = path.join(temp, 'glass.node');
  execFileSync('/usr/bin/xcrun', [
    '--sdk', 'macosx', 'clang', '-arch', arch, '-mmacosx-version-min=11.0', '-O2',
    '-fobjc-arc', '-fvisibility=hidden', '-DNAPI_VERSION=8', '-I', include,
    '-bundle', '-undefined', 'dynamic_lookup', '-framework', 'AppKit', '-framework', 'Foundation',
    '-framework', 'QuartzCore', '-framework', 'ImageIO', '-framework', 'CoreGraphics',
    path.join(root, 'native/glass.m'), '-o', binary,
  ], { stdio: 'inherit' });
  fs.renameSync(binary, path.join(output, 'glass.node'));
  console.log('build/glass.node (' + arch + ')');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
