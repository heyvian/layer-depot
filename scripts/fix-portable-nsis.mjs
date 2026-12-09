import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const builder = require.resolve('electron-builder/package.json');
const library = require.resolve('app-builder-lib/package.json', { paths: [path.dirname(builder)] });
const { version } = JSON.parse(await readFile(library, 'utf8'));
if (version !== '26.18.0') {
  throw new Error(`Review portable.nsi quoting before building with app-builder-lib ${version}.`);
}

const template = path.join(path.dirname(library), 'templates', 'nsis', 'portable.nsi');
const source = await readFile(template, 'utf8');
const original = 'ExecWait "$INSTDIR\\${APP_EXECUTABLE_FILENAME} $R0" $0';
const quoted = "ExecWait '\"$INSTDIR\\${APP_EXECUTABLE_FILENAME}\" $R0' $0";
const originalCount = source.split(original).length - 1;
const quotedCount = source.split(quoted).length - 1;

if (originalCount === 1 && quotedCount === 0) {
  await writeFile(template, source.replace(original, () => quoted));
} else if (originalCount !== 0 || quotedCount !== 1) {
  throw new Error('The pinned electron-builder portable launch template changed. Review its ExecWait quoting.');
}
