import fs from 'node:fs';
import path from 'node:path';
import { renderConfigReferenceMarkdown } from '../src/common/config/configRegistry.js';

const rootDir = path.resolve(import.meta.dirname, '..');
const outputPath = path.join(rootDir, 'docs', 'CONFIG_REFERENCE.md');

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
const markdown = renderConfigReferenceMarkdown();
fs.writeFileSync(outputPath, markdown, 'utf8');

console.log(`[ConfigDocs] Generated ${path.relative(rootDir, outputPath)} (${markdown.length} bytes).`);
