// 测试用 TS 路径加载器
// 让 `node --test` 能直接加载项目源码（.ts）：
//   - 解析 tsconfig 里的 `@/*` → 项目根目录
//   - 为无扩展名的相对导入补齐 .ts / .tsx / index.ts
// Node 26 内置 TypeScript 类型擦除，不需要额外编译步骤。

import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILE_CANDIDATES = ['', '.ts', '.tsx', '.js', '.mjs', '.json'];
const INDEX_CANDIDATES = ['.ts', '.tsx', '.js', '.mjs'];

function isFile(candidate) {
    try {
        return statSync(candidate).isFile();
    } catch {
        return false;
    }
}

function basePathFor(specifier, parentURL) {
    if (specifier.startsWith('@/')) {
        return path.join(PROJECT_ROOT, specifier.slice(2));
    }
    if (specifier.startsWith('.') && parentURL?.startsWith('file:')) {
        return path.resolve(
            path.dirname(fileURLToPath(parentURL)),
            specifier,
        );
    }
    return null;
}

export async function resolve(specifier, context, nextResolve) {
    const basePath = basePathFor(specifier, context.parentURL);

    if (basePath) {
        for (const extension of FILE_CANDIDATES) {
            const candidate = `${basePath}${extension}`;
            if (isFile(candidate)) {
                return nextResolve(pathToFileURL(candidate).href, context);
            }
        }
        for (const extension of INDEX_CANDIDATES) {
            const candidate = path.join(basePath, `index${extension}`);
            if (isFile(candidate)) {
                return nextResolve(pathToFileURL(candidate).href, context);
            }
        }
    }

    return nextResolve(specifier, context);
}
