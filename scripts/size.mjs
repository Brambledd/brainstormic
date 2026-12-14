import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

function files(path) {
  return readdirSync(path, {withFileTypes:true}).flatMap(e => {
    const name = join(path,e.name);
    return e.isDirectory() ? files(name) : [name];
  });
}

const paths = files('src');
const lines = paths.flatMap(path => {
  const rows = readFileSync(path,'utf8').split(/\r?\n/);
  if (!rows.at(-1)) rows.pop();
  return rows;
});
console.log({files:paths.length, lines:lines.length, nonempty:lines.filter(l=>l.trim()).length});
