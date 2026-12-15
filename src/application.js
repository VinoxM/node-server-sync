import { join } from 'path';
import { tryStartApplication } from './support.js';
import { startApplication } from './bootstrap/index.js';

const rootPath = join(import.meta.dirname, "../");

tryStartApplication(rootPath, () => startApplication());
