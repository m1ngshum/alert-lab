import {writeFile} from 'node:fs/promises';
import {cases} from './cases.mjs';
await writeFile(new URL('cases.json',import.meta.url),JSON.stringify(cases,null,2)+'\n');
